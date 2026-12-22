import * as crypto from 'crypto';
import { Request, Response } from 'express';
import { DRIVE_ID, driveStore } from './store';
import { DriveItem } from './types';

/**
 * Response helpers that return the same headers and bodies as the real Microsoft Graph API.
 */

/** Headers that browsers can read. 'Date' is not in this list. */
export const EXPOSED_HEADERS = [
    'ETag', 'Location', 'Preference-Applied', 'Content-Range', 'request-id', 'client-request-id',
    'ReadWriteConsistencyToken', 'Retry-After', 'SdkVersion', 'WWW-Authenticate', 'DPoP-Nonce',
    'x-ms-client-gcc-tenant', 'X-Planner-Operationid', 'x-ms-permissions-recommendations', 'Rate-Limit-Reason'
];

export const CACHE_NO_STORE = 'no-store, no-cache, max-age=0, private';
export const CACHE_PRIVATE = 'max-age=0, private';

/**
 * Downloads and upload sessions are answered by another server (my.microsoftpersonalcontent.com),
 * which has its own CORS headers.
 */
export const CONTENT_SERVER_EXPOSED_HEADERS = 'Accept-Ranges, Content-Disposition, Content-Encoding, Content-Length, Content-Type, ' +
    'Content-Version, CTag, ETag, X-ChatRecall-State, X-ChatRecall-Mode, X-ChatRecall-Generation, X-ChatRecall-Length, ' +
    'X-ChatRecall-Offset, X-ChatRecall-Token, Location, nonencryptedplayback, P1, P2, P3, P4, RateLimit-Limit, RateLimit-Remaining, ' +
    'RateLimit-Reset, Retry-After, spclientservicerequestduration, SPLogId, SPRequestDuration, SPRequestGuid, Timing-Allow-Origin, ' +
    'Transfer-Encoding, WWW-Authenticate, X-Cdnbaseurl, X-Fluid-Epoch, X-Fluid-Retries, X-Fluid-SLTelemetry, X-Fluid-Telemetry, ' +
    'X-MoveState, x-ms-diagnostics, Reauthid, X-Cache-Origin, X-MSEdge-Ref, X-ErrorCode, X-Errorsource, X-Errortype, ' +
    'X-SP-Preprocessing-Status, X-VideoEncKey';
export const CONTENT_SERVER_MAX_AGE = '2592000';

/** The Cache-Control header of errors, errors that are not listed have none */
const ERROR_CACHE_CONTROL: Record<string, string> = {
    itemNotFound: CACHE_NO_STORE,
    resourceModified: CACHE_NO_STORE,
    nameAlreadyExists: 'private'
};

export function sendError(res: Response, status: number, code: string, message: string, innerCode?: string) {
    const requestId = crypto.randomUUID();
    res.locals.errorCode = code;
    if (!res.getHeader('Cache-Control') && ERROR_CACHE_CONTROL[code]) {
        res.setHeader('Cache-Control', ERROR_CACHE_CONTROL[code]);
    }
    res.status(status).json({
        error: {
            code,
            message,
            innerError: {
                ...(innerCode ? { code: innerCode } : {}),
                date: new Date().toISOString().slice(0, 19),
                'request-id': requestId,
                'client-request-id': requestId
            }
        }
    });
}

export const sendItemNotFound = (res: Response) =>
    sendError(res, 404, 'itemNotFound', 'The resource could not be found.');
export const sendInvalidRequest = (res: Response, message = 'Invalid request') =>
    sendError(res, 400, 'invalidRequest', message);
export const sendBadRequest = (res: Response, message: string) =>
    sendError(res, 400, 'BadRequest', message);
export const sendNotSupported = (res: Response) =>
    sendError(res, 400, 'notSupported', 'Operation not supported');
export const sendNameExists = (res: Response) =>
    sendError(res, 409, 'nameAlreadyExists', 'Name already exists');

export function getServerUrl(req: Request): string {
    return `${req.protocol || 'http'}://${req.headers.host || 'localhost'}`;
}

export function getDownloadUrl(req: Request, item: DriveItem): string {
    return `${getServerUrl(req)}/download/${encodeURIComponent(item.id)}?tempauth=${crypto.randomBytes(16).toString('hex')}`;
}

/**
 * Transforms the stored item into the format of the API.
 * The stored item has internal fields like the content, which must never be returned.
 */
export function toApiItem(req: Request, item: DriveItem, withETag = false): Record<string, unknown> {
    const user = {
        application: { id: '00000000-0000-0000-0000-000000000000', displayName: 'Mock App' },
        user: { id: DRIVE_ID.toLowerCase(), displayName: 'Mock User' }
    };
    const isRoot = driveStore.isRoot(item);
    const parent = item.parentReference?.id ? driveStore.getItem(item.parentReference.id) : null;
    const result: Record<string, unknown> = {
        ...(withETag ? { '@odata.etag': item.eTag } : {}),
        ...(item.file && !item.deleted ? { '@microsoft.graph.downloadUrl': getDownloadUrl(req, item) } : {}),
        createdDateTime: item.createdDateTime,
        eTag: item.eTag,
        id: item.id,
        lastModifiedDateTime: item.lastModifiedDateTime,
        name: item.name,
        webUrl: `https://onedrive.live.com/?id=${encodeURIComponent(item.id)}`,
        ...(item.file ? { cTag: item.cTag } : {}),
        isAuthoritative: true,
        size: item.size,
        createdBy: user,
        ...(isRoot ? {} : { lastModifiedBy: user }),
        parentReference: {
            driveType: 'personal',
            driveId: DRIVE_ID,
            ...(isRoot ? {} : {
                id: item.parentReference?.id,
                ...(parent ? { name: parent.name, path: driveStore.getPath(parent) } : {})
            })
        },
        fileSystemInfo: {
            createdDateTime: item.createdDateTime,
            lastModifiedDateTime: item.lastModifiedDateTime
        }
    };
    if (item.file) result.file = item.file;
    if (item.folder) {
        result.folder = {
            childCount: driveStore.listItems(item.id).length,
            view: { sortBy: 'name', sortOrder: 'ascending', viewType: 'thumbnails' }
        };
    }
    if (isRoot) result.root = {};
    if (item.deleted) result.deleted = item.deleted;
    return result;
}

/** Applies ?$select=id,name, unknown fields are ignored */
export function selectFields(req: Request, item: DriveItem): Record<string, unknown> {
    const select = req.query.$select;
    if (!select || typeof select !== 'string') return toApiItem(req, item);

    const all = toApiItem(req, item);
    const fields = select.split(',').map(field => field.trim());
    const result: Record<string, unknown> = {};
    // The download url has a different name in $select than in the response
    if (fields.includes('content.downloadUrl') && all['@microsoft.graph.downloadUrl']) {
        result['@microsoft.graph.downloadUrl'] = all['@microsoft.graph.downloadUrl'];
    } else {
        result['@odata.etag'] = item.eTag;
    }
    for (const field of fields) {
        if (!field.startsWith('@') && all[field] !== undefined) {
            result[field] = all[field];
        }
    }
    return result;
}

export function sendItem(req: Request, res: Response, item: DriveItem, status = 200) {
    const body = selectFields(req, item);
    if (body['@odata.etag']) {
        res.setHeader('ETag', item.eTag);
        // The content server of the upload sessions has its own header
        if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-cache, max-age=0, private');
    }
    res.status(status).json(body);
}

/** The response to POST /children always has the ETag and Location headers */
export function sendCreatedItem(req: Request, res: Response, item: DriveItem) {
    res.setHeader('ETag', item.eTag);
    res.setHeader('Location', `${getServerUrl(req)}/v1.0/me/drive/items/${item.id}`);
    res.setHeader('Cache-Control', 'private');
    res.status(201).json(req.query.$select ? selectFields(req, item) : toApiItem(req, item, true));
}

/** Returns true if the response was sent because the client already has the current version */
export function sendNotModifiedIfMatches(req: Request, res: Response, tag: string): boolean {
    if (req.header('If-None-Match') !== tag) return false;
    res.setHeader('Cache-Control', CACHE_PRIVATE);
    res.status(304).end();
    return true;
}

/**
 * Returns true if the response was sent because If-Match has an outdated value.
 * Writing the content also accepts the cTag, but not '*'.
 */
export function sendIfMatchFailed(req: Request, res: Response, item: DriveItem, isContent: boolean): boolean {
    const ifMatch = req.header('If-Match');
    if (!ifMatch || ifMatch === item.eTag) return false;
    if (isContent) {
        if (ifMatch === item.cTag) return false;
        sendError(res, 412, 'notAllowed', 'ETag does not match current item\'s value');
    } else {
        if (ifMatch === '*') return false;
        sendError(res, 412, 'resourceModified', 'The resource has changed since the caller last read it; usually an eTag mismatch');
    }
    return true;
}
