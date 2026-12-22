import express, { Request, Response } from 'express';
import { DRIVE_ID, driveStore } from '../store';
import { DriveItem } from '../types';
import {
    CACHE_NO_STORE,
    CACHE_PRIVATE,
    getDownloadUrl,
    getServerUrl,
    selectFields,
    sendBadRequest,
    sendCreatedItem,
    sendError,
    sendIfMatchFailed,
    sendInvalidRequest,
    sendItem,
    sendItemNotFound,
    sendNameExists,
    sendNotModifiedIfMatches,
    sendNotSupported,
    toApiItem
} from '../responses';

const CONFLICT_BEHAVIOR = '@microsoft.graph.conflictBehavior';

/** Ids look like '0123456789ABCDEF!s' + 32 hex characters, other values are rejected with a 400 instead of a 404 */
const isValidId = (id: string) => id === 'root' || /^[0-9a-f]{1,16}!(s[0-9a-f]{32}|\d+)$/i.test(id);

function getBody(req: Request): Buffer {
    if (req.rawBody !== undefined) return Buffer.from(req.rawBody as Buffer);
    return Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
}

/** Returns the item, or sends the error and returns null */
function findItem(res: Response, id: string): DriveItem | null {
    if (!isValidId(id)) {
        // An id with a '!' is parsed as driveId!itemId, everything else is just not found
        if (id.includes('!')) {
            sendInvalidRequest(res);
        } else {
            sendError(res, 404, 'itemNotFound', 'Item not found');
        }
        return null;
    }
    const item = driveStore.getItem(id);
    if (!item) sendItemNotFound(res);
    return item;
}

/** Returns true if the name can be used, or sends the error and returns false */
function checkName(res: Response, name: unknown): name is string {
    if (typeof name !== 'string' || name.length === 0) {
        sendInvalidRequest(res, 'The item must have a name.');
        return false;
    }
    if (name.includes('/')) {
        sendInvalidRequest(res, 'The item name cannot contain a \'/\'');
        return false;
    }
    const invalid = name.match(/["*:<>?\\|]/);
    if (invalid) {
        sendInvalidRequest(res, `The provided name contains invalid character '${invalid[0]}'.`);
        return false;
    }
    if (name.trim() !== name) {
        sendInvalidRequest(res, 'The provided name cannot contain leading, or trailing, spaces.');
        return false;
    }
    if (name.endsWith('.')) {
        sendInvalidRequest(res);
        return false;
    }
    return true;
}

/** Returns the filtered items, or sends the error and returns null */
function applyFilter(res: Response, items: DriveItem[], filter: string): DriveItem[] | null {
    const match = filter.trim().match(/^(\w+)\s+(eq|ne|gt|ge|lt|le)\s+(.+)$/);
    const operators: Record<string, string> = {
        eq: 'Equal', ne: 'NotEqual', gt: 'GreaterThan', ge: 'GreaterThanOrEqual', lt: 'LessThan', le: 'LessThanOrEqual'
    };
    if (match && (match[1] === 'lastModifiedDateTime' || match[1] === 'createdDateTime')) {
        // Filtering by time is not possible, with and without quotes
        if (match[3].startsWith('\'')) {
            sendBadRequest(res, 'Invalid filter clause: A binary operator with incompatible types was detected. ' +
                `Found operand types 'Edm.DateTimeOffset' and 'Edm.String' for operator kind '${operators[match[2]]}'.`);
        } else {
            sendInvalidRequest(res);
        }
        return null;
    }
    const name = match && match[1] === 'name' && match[2] === 'eq' && match[3].match(/^'(.*)'$/);
    if (!name) {
        sendNotSupported(res);
        return null;
    }
    const value = name[1].replace(/''/g, '\'').toLowerCase();
    return items.filter(item => item.name.toLowerCase() === value);
}

const compare = (a: string, b: string) => a < b ? -1 : (a > b ? 1 : 0);
const compareNames = (a: DriveItem, b: DriveItem) => compare(a.name.toLowerCase(), b.name.toLowerCase());

/** Returns the sorted items, or sends the error and returns null. The default order is by name. */
function applyOrderBy(res: Response, items: DriveItem[], orderBy = 'name'): DriveItem[] | null {
    const sorters: ((a: DriveItem, b: DriveItem) => number)[] = [];
    for (const part of orderBy.split(',')) {
        const [field, direction] = part.trim().split(/\s+/);
        if (field === 'size') {
            sendError(res, 501, 'notSupported', 'The property SMTotalFileStreamSize is not supported for OrderBy.');
            return null;
        }
        if (field !== 'name' && field !== 'lastModifiedDateTime') {
            sendNotSupported(res);
            return null;
        }
        const factor = direction === 'desc' ? -1 : 1;
        const sorter = field === 'name'
            ? compareNames
            : (a: DriveItem, b: DriveItem) => compare(a.lastModifiedDateTime, b.lastModifiedDateTime);
        sorters.push((a, b) => factor * sorter(a, b));
    }
    return items.slice().sort((a, b) => {
        for (const sorter of sorters) {
            const result = sorter(a, b);
            if (result !== 0) return result;
        }
        return 0;
    });
}

/** Creates the missing folders of a path. Sends the error and returns null if that is not possible. */
function ensureFolders(res: Response, parent: DriveItem, names: string[]): DriveItem | null {
    let current = parent;
    for (const name of names) {
        const existing = driveStore.getItemByName(current.id, name);
        if (existing && !existing.folder) {
            sendNameExists(res);
            return null;
        }
        current = existing || driveStore.createItem({ name, parentId: current.id, isFolder: true });
    }
    return current;
}

export const createV1Router = () => {
    const app = express.Router();

    // All JSON responses have an @odata.context
    app.use((req, res, next) => {
        const originalJson = res.json;
        res.json = function (body) {
            if (res.statusCode < 300 && body && typeof body === 'object') {
                body = { '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#driveItem', ...body };
                if (!res.getHeader('Cache-Control')) {
                    res.setHeader('Cache-Control', CACHE_NO_STORE);
                }
            }
            return originalJson.call(this, body);
        };
        next();
    });

    // Only the syntax of $select is checked, unknown fields are ignored
    app.use((req, res, next) => {
        const select = req.query.$select;
        if (typeof select === 'string') {
            let position = 0;
            for (const field of select.split(',')) {
                if (field.trim() === '') {
                    sendBadRequest(res, `Parsing OData Select and Expand failed: An identifier was expected at position ${position}.`);
                    return;
                }
                position += field.length + 1;
            }
        }
        next();
    });

    // /me/drive/root is the same as /me/drive/items/root
    app.use((req, res, next) => {
        req.url = req.url.replace(/^\/v1\.0\/me\/drive\/root(?=[/:?]|$)/, '/v1.0/me/drive/items/root');
        next();
    });

    /**
     * Path-based addressing: /me/drive/items/{id}:/folder/file.json:/content
     * If the item exists, the url is changed to the id of the item, so that the normal routes are used.
     */
    app.use((req, res, next) => {
        const [path, query] = [req.url.split('?')[0], req.url.split('?').slice(1).join('?')];
        const match = path.match(/^\/v1\.0\/me\/drive\/items\/([^/:]+):\/(.+?)(?::(?:\/(.*))?)?$/);
        if (!match) return next();

        let names: string[];
        try {
            // A backslash also separates folders
            names = match[2].split('/').map(decodeURIComponent).flatMap(name => name.split('\\')).filter(name => name.length > 0);
        } catch {
            sendInvalidRequest(res);
            return;
        }
        const action = match[3];
        const parent = findItem(res, decodeURIComponent(match[1]));
        if (!parent) return;

        let item: DriveItem | null = parent;
        for (const name of names) {
            item = item && driveStore.getItemByName(item.id, name);
        }

        const isUpload = action === 'content' && req.method === 'PUT';
        const isUploadSession = action === 'createUploadSession' && req.method === 'POST';
        if (isUploadSession || (isUpload && !item)) {
            const fileName = names[names.length - 1];
            const dangerous = names.join('').match(/[*<>?]/);
            if (dangerous) {
                sendInvalidRequest(res, `A potentially dangerous Request.Path value was detected from the client (${dangerous[0]}).`);
                return;
            }
            if (!names.every(name => checkName(res, name))) return;
            const folder = ensureFolders(res, parent, names.slice(0, -1));
            if (!folder) return;

            if (isUploadSession) {
                const session = driveStore.createUploadSession(folder.id, fileName);
                const uploadUrl = `${getServerUrl(req)}/v1.0${session.uploadUrl}`;
                res.setHeader('Location', uploadUrl);
                res.status(200).json({
                    uploadUrl,
                    expirationDateTime: session.expirationDateTime,
                    nextExpectedRanges: ['0-']
                });
                return;
            }
            const created = driveStore.createItem({
                name: fileName,
                parentId: folder.id,
                content: getBody(req)
            });
            sendItem(req, res, created, 201);
            return;
        }

        if (!item) {
            sendItemNotFound(res);
            return;
        }
        req.url = `/v1.0/me/drive/items/${item.id}${action ? '/' + action : ''}${query ? '?' + query : ''}`;
        next();
    });

    // GET /me/drive/items/{id}
    app.get('/v1.0/me/drive/items/:itemId', (req: Request, res: Response) => {
        const item = findItem(res, req.params.itemId as string);
        if (!item) return;
        if (sendNotModifiedIfMatches(req, res, item.eTag)) return;
        sendItem(req, res, item);
    });

    // GET /me/drive/items/{id}/children
    app.get('/v1.0/me/drive/items/:itemId/children', (req: Request, res: Response) => {
        const folder = findItem(res, req.params.itemId as string);
        if (!folder) return;
        if (!folder.folder) {
            sendError(res, 422, 'notSupported', 'Children cannot be listed from an item that is not a folder', 'unprocessableEntity');
            return;
        }

        for (const option of ['$skip', '$count']) {
            if (req.query[option] !== undefined && req.query[option] !== 'false') {
                sendInvalidRequest(res, `${option} is not supported on this API. Only URLs returned by the API can be used to page.`);
                return;
            }
        }

        let children: DriveItem[] | null = driveStore.listItems(folder.id);
        if (typeof req.query.$filter === 'string') {
            children = applyFilter(res, children, req.query.$filter);
            if (!children) return;
        }
        children = applyOrderBy(res, children, req.query.$orderby as string | undefined);
        if (!children) return;

        // Paging with $top and the $skiptoken of the @odata.nextLink
        const skipToken = req.query.$skiptoken || req.query.$skipToken;
        const skip = parseInt(skipToken as string, 10) || 0;
        const top = parseInt(req.query.$top as string, 10);
        const end = isNaN(top) ? children.length : skip + top;
        const response: Record<string, unknown> = {};
        if (top > 0 && end < children.length) {
            const url = new URL(req.originalUrl, getServerUrl(req));
            url.searchParams.delete('$skipToken');
            url.searchParams.set('$skiptoken', end.toString());
            response['@odata.nextLink'] = url.toString();
        }
        response.value = children.slice(skip, end).map(child => selectFields(req, child));
        res.json(response);
    });

    // GET /me/drive/items/{id}/search(q='query')
    app.get('/v1.0/me/drive/items/:itemId/search\\(q=\':query\'\\)', (req: Request, res: Response) => {
        const folder = findItem(res, req.params.itemId as string);
        if (!folder) return;
        const query = ((req.params.query as string) || '').replace(/'$/, '').toLowerCase();
        const results = driveStore.getAllItems().filter(item => {
            return item.id !== folder.id &&
                item.name.toLowerCase().includes(query) &&
                driveStore.isInside(item, folder.id);
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json({ value: results.map(item => selectFields(req, item)) });
    });

    // POST /me/drive/items/{parent-id}/children (Create Metadata / Folder)
    app.post('/v1.0/me/drive/items/:itemId/children', (req: Request, res: Response) => {
        const parentId = req.params.itemId as string;
        if (!isValidId(parentId)) {
            sendError(res, 500, 'generalException', 'General exception while processing');
            return;
        }
        const parent = findItem(res, parentId);
        if (!parent) return;

        const body = req.body || {};
        if (!checkName(res, body.name)) return;

        const isFolder = !!body.folder;
        const conflictBehavior = body[CONFLICT_BEHAVIOR] || 'fail';
        const existing = driveStore.getItemByName(parent.id, body.name);
        let name = body.name;
        if (existing) {
            if (conflictBehavior === 'rename') {
                name = driveStore.getFreeName(parent.id, name);
            } else if (conflictBehavior === 'replace' && !isFolder && existing.file) {
                sendItem(req, res, driveStore.updateContent(existing, Buffer.alloc(0)));
                return;
            } else {
                sendNameExists(res);
                return;
            }
        }
        sendCreatedItem(req, res, driveStore.createItem({
            name,
            parentId: parent.id,
            isFolder
        }));
    });

    // DELETE /me/drive/items/{id}
    app.delete('/v1.0/me/drive/items/:itemId', (req: Request, res: Response) => {
        const item = findItem(res, req.params.itemId as string);
        if (!item) return;
        if (driveStore.isRoot(item)) {
            sendInvalidRequest(res, 'Cannot delete root');
            return;
        }
        if (sendIfMatchFailed(req, res, item, false)) return;

        driveStore.deleteItem(item.id);
        res.setHeader('Cache-Control', CACHE_PRIVATE);
        res.status(204).send();
    });

    // PATCH /me/drive/items/{id}
    app.patch('/v1.0/me/drive/items/:itemId', (req: Request, res: Response) => {
        const item = findItem(res, req.params.itemId as string);
        if (!item) return;
        if (driveStore.isRoot(item)) {
            sendInvalidRequest(res, 'Cannot modify root');
            return;
        }
        if (sendIfMatchFailed(req, res, item, false)) return;

        const body = req.body || {};
        let name: string | undefined;
        if (body.name !== undefined) {
            if (!checkName(res, body.name)) return;
            name = body.name;
        }
        let parentId: string | undefined;
        if (body.parentReference?.id) {
            const parent = findItem(res, body.parentReference.id);
            if (!parent) return;
            parentId = parent.id;
        }

        const targetParentId = parentId || item.parentReference!.id!;
        const existing = driveStore.getItemByName(targetParentId, name || item.name);
        if (existing && existing.id !== item.id) {
            if (body[CONFLICT_BEHAVIOR] !== 'rename') {
                sendNameExists(res);
                return;
            }
            name = driveStore.getFreeName(targetParentId, name || item.name);
        }
        sendItem(req, res, driveStore.updateMetadata(item, { name, parentId }));
    });

    // GET /me/drive/items/{id}/content
    app.get('/v1.0/me/drive/items/:itemId/content', (req: Request, res: Response) => {
        const item = findItem(res, req.params.itemId as string);
        if (!item) return;
        if (!item.file) {
            // A folder has no content, the real API has no message for this
            res.setHeader('Cache-Control', CACHE_PRIVATE);
            sendError(res, 404, 'UnknownError', '');
            return;
        }
        if (sendNotModifiedIfMatches(req, res, item.cTag)) return;
        res.setHeader('Cache-Control', CACHE_PRIVATE);
        /**
         * On the real API, the download is on another host. Clients do not send the
         * Authorization header there when they follow the redirect. The mock only has one host,
         * so the download route must know that the header comes from a redirect.
         */
        res.setHeader('Location', getDownloadUrl(req, item) + '&redirected=true');
        res.status(302).end();
    });

    // PUT /me/drive/items/{id}/content
    app.put('/v1.0/me/drive/items/:itemId/content', (req: Request, res: Response) => {
        const item = findItem(res, req.params.itemId as string);
        if (!item) return;
        if (!item.file) {
            sendItemNotFound(res);
            return;
        }
        if (sendIfMatchFailed(req, res, item, true)) return;
        sendItem(req, res, driveStore.updateContent(item, getBody(req)));
    });

    // GET /me/drive/items/{id}/delta
    app.get('/v1.0/me/drive/items/:itemId/delta', (req: Request, res: Response) => {
        const folder = findItem(res, req.params.itemId as string);
        if (!folder) return;
        const result = driveStore.getDelta(folder, req.query.token as string | undefined);
        const path = driveStore.isRoot(folder) ? 'root' : `items/${folder.id}`;
        res.json({
            '@odata.deltaLink': `${getServerUrl(req)}/v1.0/me/drive/${path}/delta?token=${result.token}`,
            value: result.items.map(item => toApiItem(req, item))
        });
    });

    // --- Drives & Shared Content ---
    const user = { user: { id: DRIVE_ID.toLowerCase(), displayName: 'Mock User' } };
    const created = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const defaultDrive = {
        createdDateTime: created,
        description: '',
        id: DRIVE_ID,
        lastModifiedDateTime: created,
        name: 'OneDrive',
        webUrl: 'https://onedrive.live.com/',
        driveType: 'personal',
        createdBy: user,
        lastModifiedBy: user,
        owner: user,
        quota: { deleted: 0, remaining: 5368709120, state: 'normal', total: 5368709120, used: 0 }
    };

    app.get('/v1.0/me/drive', (req, res) => {
        res.json(defaultDrive);
    });

    app.get('/v1.0/me/drives', (req, res) => {
        res.json({ value: [defaultDrive] });
    });

    app.get('/v1.0/drives/:driveId', (req, res) => {
        res.json(defaultDrive);
    });

    app.get(['/v1.0/me/drive/sharedWithMe', '/v1.0/me/drive/recent', '/v1.0/me/drive/following'], (req, res) => {
        res.json({ value: [] });
    });

    // --- Special Folders ---
    app.get('/v1.0/me/drive/special/:folderName', (req, res) => {
        sendItem(req, res, driveStore.getItem('root')!);
    });

    // --- Advanced Item Operations ---
    app.post('/v1.0/me/drive/items/:itemId/copy', (req, res) => {
        const item = findItem(res, req.params.itemId);
        if (!item) return;
        const parent = findItem(res, req.body?.parentReference?.id || item.parentReference?.id || 'root');
        if (!parent) return;

        // The real API copies in the background and reports errors like an existing name only at the monitor url
        const name = req.body?.name || item.name;
        if (!driveStore.getItemByName(parent.id, name)) {
            driveStore.copyItem(item, parent.id, name);
        }
        res.setHeader('Location', `${getServerUrl(req)}/v1.0/monitor/mock-copy-job-12345`);
        res.setHeader('Cache-Control', CACHE_PRIVATE);
        res.status(202).end();
    });

    app.post('/v1.0/me/drive/items/:itemId/createLink', (req, res) => {
        if (!findItem(res, req.params.itemId)) return;
        res.json({
            id: "mock-link-id",
            roles: ["write"],
            link: { webUrl: "https://mock-onedrive-link/123" }
        });
    });

    app.get('/v1.0/me/drive/items/:itemId/permissions', (req, res) => {
        res.json({ value: [{ id: "perm1", roles: ["write"] }] });
    });

    app.post('/v1.0/me/drive/items/:itemId/invite', (req, res) => {
        res.json({ value: [{ id: "perm1", roles: ["write"] }] });
    });

    app.delete('/v1.0/me/drive/items/:itemId/permissions/:permId', (req, res) => {
        res.status(204).send();
    });

    app.get('/v1.0/me/drive/items/:itemId/versions', (req, res) => {
        res.json({ value: [] });
    });

    app.post('/v1.0/me/drive/items/:itemId/versions/:versionId/restoreVersion', (req, res) => {
        res.status(204).send();
    });

    app.post('/v1.0/me/drive/items/:itemId/checkout', (req, res) => {
        res.status(204).send();
    });

    app.post('/v1.0/me/drive/items/:itemId/checkin', (req, res) => {
        res.status(204).send();
    });

    app.get('/v1.0/me/drive/items/:itemId/thumbnails', (req, res) => {
        res.json({
            value: [
                { id: "0", large: { url: "https://mock-thumbnail-url/large" } }
            ]
        });
    });

    app.get('/v1.0/me/drive/items/:itemId/activities', (req, res) => {
        res.json({ value: [] });
    });

    // --- Subscriptions ---
    app.post('/v1.0/subscriptions', (req, res) => {
        res.status(201).json({
            id: "mock-subscription-123",
            expirationDateTime: new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString(),
            clientState: req.body.clientState || "mock-secret"
        });
    });

    app.get('/v1.0/subscriptions', (req, res) => {
        res.json({ value: [] });
    });

    // --- Upload Sessions ---
    // They are answered by the content server, which has other caching headers than the Graph API
    app.all('/v1.0/upload-sessions/:sessionId', (req, res, next) => {
        const sessionId = req.params.sessionId as string;
        if (!driveStore.isValidSessionSignature(sessionId, req.query.tempauth)) {
            res.setHeader('Cache-Control', 'private');
            res.status(401).json({ error: { code: 'unauthenticated', innerError: { code: 'invalidSignature' }, message: 'Token contains invalid signature.' } });
            return;
        }
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.setHeader('Expires', '-1');
        res.setHeader('Pragma', 'no-cache');
        if (driveStore.getUploadSession(sessionId)) {
            next();
            return;
        }
        // Errors of the content server have no innerError
        const message = driveStore.getUploadSessionEnd(sessionId) === 'completed'
            ? 'The upload session was not found'
            : 'The resource could not be found.';
        res.status(404).json({ error: { code: 'itemNotFound', message } });
    });

    const sendSessionState = (res: Response, session: NonNullable<ReturnType<typeof driveStore.getUploadSession>>, status: number) => {
        const received = session.received.length;
        // With a known size, the end of the range is part of it
        const range = received > 0 && session.total !== undefined ? `${received}-${session.total - 1}` : `${received}-`;
        res.status(status).json({ expirationDateTime: session.expirationDateTime, nextExpectedRanges: [range] });
    };

    app.get('/v1.0/upload-sessions/:sessionId', (req, res) => {
        sendSessionState(res, driveStore.getUploadSession(req.params.sessionId as string)!, 200);
    });

    app.delete('/v1.0/upload-sessions/:sessionId', (req, res) => {
        driveStore.deleteUploadSession(req.params.sessionId as string, 'cancelled');
        res.status(204).end();
    });

    app.put('/v1.0/upload-sessions/:sessionId', (req, res) => {
        const sessionId = req.params.sessionId as string;
        const session = driveStore.getUploadSession(sessionId)!;

        session.received = Buffer.concat([session.received, getBody(req)]);
        const total = parseInt(req.header('Content-Range')?.split('/')[1] || '', 10);
        if (!isNaN(total)) session.total = total;
        // Without Content-Range, the whole file is in this request
        if (!isNaN(total) && session.received.length < total) {
            sendSessionState(res, session, 202);
            return;
        }

        driveStore.deleteUploadSession(sessionId);
        const existing = driveStore.getItemByName(session.parentId, session.filename);
        if (existing) {
            sendItem(req, res, driveStore.updateContent(existing, session.received));
        } else {
            sendItem(req, res, driveStore.createItem({
                name: session.filename,
                parentId: session.parentId,
                content: session.received
            }), 201);
        }
    });

    // An unknown segment after an item is handled like an unknown item
    app.all('/v1.0/me/drive/items/:itemId/:segment', (req, res) => {
        sendError(res, 404, 'itemNotFound', 'Item not found');
    });

    // Unknown routes
    app.use('/v1.0', (req, res) => {
        const segment = req.path.split('/').filter(Boolean).pop() || '';
        sendBadRequest(res, `Resource not found for the segment '${segment}'.`);
    });

    return app;
};

/** The download urls work without a token, and return an error if the client sends one */
export const createDownloadRouter = () => {
    const app = express.Router();
    app.get('/download/:itemId', (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'private');
        if (req.headers.authorization && req.query.redirected !== 'true') {
            res.status(401).json({ error: { code: 'unauthenticated', message: 'Unauthenticated' } });
            return;
        }
        const item = driveStore.getItem(req.params.itemId as string);
        if (!item || !item.file) {
            sendItemNotFound(res);
            return;
        }
        // The ETag is the eTag of the item, the CTag has the numbers of the eTag and the cTag
        const guid = item.eTag.match(/\{[^}]+\}/)![0];
        res.setHeader('ETag', item.eTag);
        res.setHeader('CTag', `${guid},${item.version},${item.contentVersion}`);
        res.setHeader('Accept-Ranges', 'bytes');
        // A dot is also encoded
        const encodedName = encodeURIComponent(item.name).replace(/\./g, '%2E');
        res.setHeader('Content-Disposition', `attachment;filename*=utf-8''${encodedName};filename="${item.name}"`);
        res.setHeader('Content-Type', item.file.mimeType);

        const content = item.content || Buffer.alloc(0);
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.header('Range') || '');
        const size = content.length;
        if (range && (range[1] || range[2])) {
            const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
            const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
            if (start <= end) {
                res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
                res.status(206).end(content.subarray(start, end + 1));
                return;
            }
        }
        res.end(content);
    });
    return app;
};
