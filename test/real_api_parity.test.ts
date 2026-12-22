import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestEnvironment } from './config';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Details of the real API in which the mock was different.
 * All files are created in one folder that is deleted at the end,
 * so this file can also run against a real OneDrive.
 */
describe('Parity with the real Microsoft Graph API', () => {
    const isBrowser = typeof window !== 'undefined';
    const root = '/me/drive/items/root/children';
    const outdatedETag = '"{00000000-0000-0000-0000-000000000000},1"';
    const json = { 'Content-Type': 'application/json' };
    let env: Awaited<ReturnType<typeof setupTestEnvironment>>;
    let folder: any;

    const randomName = (extension = '') => 'parity-' + Math.random().toString(36).substring(2) + extension;

    /** If token is null, no Authorization header is sent */
    async function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, token: string | null = env.token) {
        const isJson = body !== undefined && typeof body !== 'string';
        const res = await fetch(path.startsWith('http') ? path : `${env.baseUrl}/v1.0${path}`, {
            method,
            headers: {
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(isJson ? json : {}),
                ...headers
            },
            body: isJson ? JSON.stringify(body) : body as string | undefined
        });
        const text = await res.text();
        let data: any;
        try {
            data = JSON.parse(text);
        } catch {
            data = undefined;
        }
        return { status: res.status, headers: res.headers, text, data, code: data?.error?.code, message: data?.error?.message };
    }

    const item = (id: string) => `/me/drive/items/${id}`;
    const byPath = (path: string, parentId = folder.id) => `/me/drive/items/${parentId}:/${path}`;
    const upload = async (name: string, content = '{"a":1}', parentId = folder.id) =>
        (await request('PUT', byPath(name, parentId) + ':/content', content, json)).data;
    const createFolder = async (name = randomName(), parentId = folder.id) =>
        (await request('POST', item(parentId) + '/children', { name, folder: {} })).data;
    const names = (response: { data: any }) => response.data.value.map((child: any) => child.name);

    beforeAll(async () => {
        env = await setupTestEnvironment();
        folder = (await request('POST', root, { name: randomName(), folder: {} })).data;
    });

    afterAll(async () => {
        if (folder) await request('DELETE', item(folder.id));
        if (env) env.close();
    });

    it('should not expose the Date header to browsers', async () => {
        const res = await request('GET', item(folder.id) + '?$select=id');
        expect(res.headers.get('etag')).toBe(res.data['@odata.etag']);
        if (isBrowser) {
            expect(res.headers.get('date')).toBe(null);
        } else {
            expect(res.headers.get('date')).toBeTruthy();
        }
    });

    it('should not support $filter by time', async () => {
        const list = item(folder.id) + '/children?$filter=';
        const quoted = await request('GET', list + encodeURIComponent('lastModifiedDateTime ge \'2026-01-01T00:00:00Z\''));
        expect(quoted.status).toBe(400);
        expect(quoted.code).toBe('BadRequest');
        expect(quoted.message).toContain('\'Edm.DateTimeOffset\' and \'Edm.String\' for operator kind \'GreaterThanOrEqual\'');
        const unquoted = await request('GET', list + encodeURIComponent('lastModifiedDateTime ge 2026-01-01T00:00:00Z'));
        expect(unquoted.status).toBe(400);
        expect(unquoted.code).toBe('invalidRequest');
        const unknown = await request('GET', list + encodeURIComponent('foo eq \'a\''));
        expect(unknown.status).toBe(400);
        expect(unknown.code).toBe('notSupported');
    });

    it('should filter, sort and page listings', async () => {
        const parent = await createFolder();
        for (const name of ['b.json', 'a.json', 'c.json']) {
            await upload(name, '{}', parent.id);
        }
        const list = item(parent.id) + '/children';
        expect(names(await request('GET', list))).toEqual(['a.json', 'b.json', 'c.json']);
        expect(names(await request('GET', list + '?$orderby=name desc'))).toEqual(['c.json', 'b.json', 'a.json']);
        expect(names(await request('GET', list + '?$filter=' + encodeURIComponent('name eq \'a.json\'')))).toEqual(['a.json']);
        expect((await request('GET', list + '?$orderby=size')).status).toBe(501);
        expect((await request('GET', list + '?$orderby=createdDateTime')).code).toBe('notSupported');

        const page = await request('GET', list + '?$top=2');
        expect(names(page)).toEqual(['a.json', 'b.json']);
        const nextLink = page.data['@odata.nextLink'];
        expect(new URL(nextLink).searchParams.has('$skiptoken')).toBe(true);
        expect(names(await request('GET', nextLink))).toEqual(['c.json']);
    });

    it('should reject listings of files and malformed ids', async () => {
        const file = await upload(randomName('.json'));
        const ofFile = await request('GET', item(file.id) + '/children');
        expect(ofFile.status).toBe(422);
        expect(ofFile.code).toBe('notSupported');
        for (const path of [item('DOESNOTEXIST!999'), item('DOESNOTEXIST!999') + '/children']) {
            const malformed = await request('GET', path);
            expect(malformed.status).toBe(400);
            expect(malformed.code).toBe('invalidRequest');
        }
    });

    it('should have unique names in a folder, ignoring the case', async () => {
        const id = randomName();
        const children = item(folder.id) + '/children';
        expect((await request('POST', children, { name: id + '.json', file: {} })).status).toBe(201);
        for (const body of [
            { name: id + '.json', file: {} },
            { name: id + '.json', file: {}, '@microsoft.graph.conflictBehavior': 'fail' },
            { name: id.toUpperCase() + '.json', file: {} }
        ]) {
            const res = await request('POST', children, body);
            expect(res.status).toBe(409);
            expect(res.code).toBe('nameAlreadyExists');
        }
        const renamed = await request('POST', children, { name: id + '.json', file: {}, '@microsoft.graph.conflictBehavior': 'rename' });
        expect(renamed.status).toBe(201);
        expect(renamed.data.name).toBe(id + ' 1.json');
        expect((await request('PATCH', item(renamed.data.id), { name: id + '.json' })).status).toBe(409);
        expect((await request('GET', byPath(id.toUpperCase() + '.JSON'))).status).toBe(200);
    });

    it('should reject missing and invalid names', async () => {
        const children = item(folder.id) + '/children';
        const invalid = await request('POST', children, { name: 'a:b.json', file: {} });
        expect(invalid.status).toBe(400);
        expect(invalid.message).toBe('The provided name contains invalid character \':\'.');
        for (const name of ['a?b.json', 'a*b.json', 'a\\b.json', 'a|b.json', 'a/b.json', ' a.json', 'a.json ', 'a.', '..']) {
            const res = await request('POST', children, { name, file: {} });
            expect([name, res.status, res.code]).toEqual([name, 400, 'invalidRequest']);
        }
        for (const name of ['a?b.json', 'a*b.json', 'a:b.json', 'a|b.json']) {
            expect((await request('PUT', byPath(encodeURIComponent(name)) + ':/content', '{}', json)).status).toBe(400);
        }
        const missing = await request('POST', children, { folder: {} });
        expect(missing.status).toBe(400);
        expect(missing.message).toBe('The item must have a name.');
    });

    it('should return 412 for an outdated If-Match', async () => {
        const file = await upload(randomName('.json'));
        const ifMatch = { 'If-Match': outdatedETag };
        const put = await request('PUT', item(file.id) + '/content', '{}', { ...json, ...ifMatch });
        expect([put.status, put.code]).toEqual([412, 'notAllowed']);
        const patch = await request('PATCH', item(file.id), { name: randomName('.json') }, ifMatch);
        expect([patch.status, patch.code]).toEqual([412, 'resourceModified']);
        const del = await request('DELETE', item(file.id), undefined, ifMatch);
        expect([del.status, del.code]).toEqual([412, 'resourceModified']);
    });

    it('should accept the cTag but not * when writing the content', async () => {
        const file = await upload(randomName('.json'));
        const byCTag = await request('PUT', item(file.id) + '/content', '{"a":2}', { ...json, 'If-Match': file.cTag });
        expect(byCTag.status).toBe(200);
        const any = await request('PUT', item(file.id) + '/content', '{"a":3}', { ...json, 'If-Match': '*' });
        expect(any.status).toBe(412);
    });

    it('should reject parallel writes with the same If-Match', async () => {
        const file = await upload(randomName('.json'));
        const results = await Promise.all([1, 2, 3].map(i =>
            request('PUT', item(file.id) + '/content', `{"a":${i}}`, { ...json, 'If-Match': file.eTag })
        ));
        // If the writes run at exactly the same time, the real API sometimes returns a 409 instead of the 412,
        // and in rare cases accepts two of them.
        expect(results.filter(res => res.status === 200).length).toBeGreaterThanOrEqual(1);
        results.filter(res => res.status !== 200).forEach(res => expect([409, 412]).toContain(res.status));
    });

    it('should return items in the format of the real API', async () => {
        const file = await upload(randomName('.json'));
        expect(file.eTag).toMatch(/^"\{[0-9A-F-]{36}\},\d+"$/);
        expect(file.cTag).toMatch(/^"c:\{[0-9A-F-]{36}\},\d+"$/);
        expect(file.lastModifiedDateTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        expect(file.id).toContain('!');
        expect(file.file.mimeType).toBe('application/json');
        const empty = (await request('POST', item(folder.id) + '/children', { name: randomName('.json'), file: {} })).data;
        expect(empty.file).toEqual({ mimeType: 'application/json', hashes: { quickXorHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' } });
        expect(empty.size).toBe(0);
        const listed = (await request('GET', item(folder.id) + '/children')).data.value.find((child: any) => child.id === file.id);
        expect(listed.content).toBe(undefined);
        expect(listed['@microsoft.graph.downloadUrl']).toBeTruthy();
        expect(folder.cTag).toBe(undefined);

        const renamed = (await request('PATCH', item(file.id), { name: randomName('.json') })).data;
        expect(renamed.eTag).not.toBe(file.eTag);
        expect(renamed.cTag).toBe(file.cTag);
    });

    it('should ignore the Content-Type of an upload', async () => {
        const res = await request('PUT', byPath(randomName('.json')) + ':/content', '1', { 'Content-Type': 'text/plain' });
        expect(res.data.file.mimeType).toBe('application/json');
        const noExtension = await request('PUT', byPath(randomName()) + ':/content', '1', json);
        expect(noExtension.data.file.mimeType).toBe('application/octet-stream');
    });

    it('should calculate the quickXorHash', async () => {
        // More than 20 bytes, so that the hash wraps around
        const file = await upload(randomName('.txt'), 'The quick brown fox jumps over the lazy dog');
        expect(file.file.hashes.quickXorHash).toBe('bMSlbysmxJL6S75XwfMcQZOpcr4=');
    });

    it('should download via a redirect or the downloadUrl', async () => {
        const file = await upload(randomName('.json'), '{"download":true}');
        const res = await request('GET', item(file.id) + '/content');
        expect(res.text).toBe('{"download":true}');
        expect(res.headers.get('etag')).toBeTruthy();
        if (!isBrowser) {
            const redirect = await fetch(`${env.baseUrl}/v1.0${item(file.id)}/content`, {
                headers: { Authorization: `Bearer ${env.token}` },
                redirect: 'manual'
            });
            expect(redirect.status).toBe(302);
            expect(redirect.headers.get('location')).toBeTruthy();
        }

        const url = file['@microsoft.graph.downloadUrl'];
        expect((await request('GET', url, undefined, {}, null)).text).toBe('{"download":true}');
        expect((await request('GET', url)).status).toBe(401);

        const wrongSelect = await request('GET', item(file.id) + '?$select=id,@microsoft.graph.downloadUrl');
        expect(wrongSelect.data['@microsoft.graph.downloadUrl']).toBe(undefined);
        const select = await request('GET', item(file.id) + '?$select=id,content.downloadUrl');
        expect(select.data['@microsoft.graph.downloadUrl']).toBeTruthy();
    });

    it('should support If-None-Match', async () => {
        const file = await upload(randomName('.json'));
        expect((await request('GET', item(file.id), undefined, { 'If-None-Match': file.eTag })).status).toBe(304);
        expect((await request('GET', item(file.id) + '/content', undefined, { 'If-None-Match': file.cTag })).status).toBe(304);
    });

    it('should support nested paths', async () => {
        const path = `${randomName()}/sub/file.json`;
        const res = await request('PUT', byPath(path) + ':/content', '{"nested":1}', json);
        expect(res.status).toBe(201);
        expect(res.data.parentReference.path.endsWith('/sub')).toBe(true);
        expect((await request('GET', byPath(path))).data.id).toBe(res.data.id);
        expect((await request('GET', byPath(path) + ':/content')).text).toBe('{"nested":1}');
    });

    it('should delete the children of a deleted folder', async () => {
        const parent = await createFolder();
        const file = await upload('child.json', '{}', parent.id);
        expect((await request('DELETE', item(parent.id))).status).toBe(204);
        const child = await request('GET', item(file.id));
        expect(child.status).toBe(404);
        expect(child.message).toBe('The resource could not be found.');
    });

    it('should store the content of upload sessions', async () => {
        const path = byPath(randomName('.bin'));
        const session = (await request('POST', path + ':/createUploadSession', {})).data;
        expect(session.nextExpectedRanges).toBeTruthy();
        const res = await request('PUT', session.uploadUrl, 'hello', { 'Content-Range': 'bytes 0-4/5' }, null);
        expect(res.status).toBe(201);
        expect(res.data.size).toBe(5);
        expect((await request('GET', path + ':/content')).text).toBe('hello');
    });

    it('should copy a file', async () => {
        const file = await upload(randomName('.json'), '{"copy":1}');
        const name = randomName('.json');
        const res = await request('POST', item(file.id) + '/copy', { name });
        expect(res.status).toBe(202);
        expect(res.text).toBe('');
        // The real API copies in the background
        let copy = await request('GET', byPath(name) + ':/content');
        for (let i = 0; i < 8 && copy.status !== 200; i++) {
            await new Promise(resolve => setTimeout(resolve, 500));
            copy = await request('GET', byPath(name) + ':/content');
        }
        expect(copy.text).toBe('{"copy":1}');
    }, 10000);

    it('should return the delta of a folder', async () => {
        const parent = await createFolder();
        const first = await request('GET', item(parent.id) + '/delta');
        expect(first.status).toBe(200);
        expect(first.data['@odata.deltaLink']).toBeTruthy();
        expect(first.data['@odata.context']).toBeTruthy();
    });

    it('should validate batches', async () => {
        const part = (id: string) => ({ id, method: 'GET', url: item(folder.id) + '?$select=id' });
        const batch = (requests: unknown[], token?: string | null) => request('POST', '/$batch', { requests }, {}, token);
        const noToken = await batch([part('1')], null);
        expect([noToken.status, noToken.code]).toEqual([401, 'InvalidAuthenticationToken']);
        expect((await batch([])).message).toBe('Invalid batch payload format.');
        expect((await batch(new Array(21).fill(0).map((_, i) => part(String(i))))).message).toBe('Number of requests inside batch exceed the limit.');
        expect((await batch([part('1'), part('1')])).message).toBe('Request Id 1 has to be unique in a batch.');
    });

    it('should run the parts of a batch like normal requests', async () => {
        const file = await upload(randomName('.json'));
        const res = await request('POST', '/$batch', {
            requests: [
                { id: 'select', method: 'GET', url: item(file.id) + '?$select=id,name' },
                { id: 'missing', method: 'GET', url: byPath('missing.json') },
                { id: 'content', method: 'GET', url: item(file.id) + '/content' }
            ]
        });
        const part = (id: string) => res.data.responses.find((response: any) => response.id === id);
        expect(Object.keys(part('select').body).sort()).toEqual(['@odata.context', '@odata.etag', 'id', 'name']);
        expect(part('missing').status).toBe(404);
        expect(part('missing').body.error.code).toBe('itemNotFound');
        expect(part('content').status).toBe(302);
        expect(part('content').headers.Location).toBeTruthy();
    });

    it('should return errors in the format of the real API', async () => {
        const noToken = await request('GET', item(folder.id), undefined, {}, null);
        expect([noToken.status, noToken.code, noToken.message]).toEqual([401, 'InvalidAuthenticationToken', 'Access token is empty.']);
        expect(noToken.data.error.innerError['request-id']).toBeTruthy();
        const invalidToken = await request('GET', item(folder.id), undefined, {}, 'wrong');
        expect([invalidToken.status, invalidToken.code]).toEqual([401, 'InvalidAuthenticationToken']);
        const invalidJson = await request('POST', item(folder.id) + '/children', '{bad', json);
        expect([invalidJson.status, invalidJson.code]).toEqual([400, 'BadRequest']);
        const unknownRoute = await request('GET', '/me/drive/doesnotexist');
        expect([unknownRoute.status, unknownRoute.message]).toEqual([400, 'Resource not found for the segment \'doesnotexist\'.']);
        expect((await request('GET', '/me/drive')).data.driveType).toBeTruthy();
    });
    describe('caching and CORS headers', () => {
        const NO_STORE = 'no-store, no-cache, max-age=0, private';
        /** Cache-Control, Expires and Pragma can be read in browsers without being exposed */
        const caching = (res: { headers: Headers }) => ['cache-control', 'expires', 'pragma'].map(name => res.headers.get(name));

        it('should have the caching headers of the real API on errors', async () => {
            const unknownId = await request('GET', item('doesnotexist'));
            expect([unknownId.status, unknownId.code, unknownId.message]).toEqual([404, 'itemNotFound', 'Item not found']);
            expect(caching(unknownId)).toEqual([NO_STORE, null, null]);
            const unknownSegment = await request('GET', item(folder.id) + '/doesnotexist');
            expect([unknownSegment.status, unknownSegment.code]).toEqual([404, 'itemNotFound']);

            const file = await upload(randomName('.json'));
            const outdated = await request('PATCH', item(file.id), { name: randomName() }, { 'If-Match': outdatedETag });
            expect([outdated.status, ...caching(outdated)]).toEqual([412, NO_STORE, null, null]);
            const name = randomName();
            const create = () => request('POST', item(folder.id) + '/children', { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
            await create();
            const conflict = await create();
            expect([conflict.status, ...caching(conflict)]).toEqual([409, 'private', null, null]);
            const noToken = await request('GET', item(folder.id), undefined, {}, null);
            expect([noToken.status, ...caching(noToken)]).toEqual([401, null, null, null]);

            const invalidSelect = await request('GET', item(folder.id) + '?$select=id,,name');
            expect([invalidSelect.status, invalidSelect.code, invalidSelect.message])
                .toEqual([400, 'BadRequest', 'Parsing OData Select and Expand failed: An identifier was expected at position 3.']);
            expect(caching(invalidSelect)).toEqual([null, null, null]);

            const folderContent = await request('GET', item(folder.id) + '/content');
            expect([folderContent.status, folderContent.code, ...caching(folderContent)]).toEqual([404, 'UnknownError', 'max-age=0, private', null, null]);
            const search = await request('GET', item(folder.id) + `/search(q='${randomName()}')`);
            expect(caching(search)).toEqual(['no-store', null, null]);
        });

        it('should handle upload sessions like the content server', async () => {
            const send = (method: string, url: string, body?: Uint8Array, headers: Record<string, string> = {}) =>
                fetch(url, { method, body: body as BodyInit | undefined, headers });
            const start = async () => (await request('POST', byPath(randomName('.bin')) + ':/createUploadSession', {})).data.uploadUrl as string;
            const contentServer = ['no-cache, no-store', '-1', 'no-cache'];

            const url = await start();
            const size = 327680;
            // Chunks without a Content-Type are accepted
            const chunk = await send('PUT', url, new Uint8Array(size).fill(97), { 'Content-Range': `bytes 0-${size - 1}/${size + 5}` });
            expect(chunk.status).toBe(202);
            expect(caching(chunk)).toEqual(contentServer);
            expect((await chunk.json()).nextExpectedRanges).toEqual([`${size}-${size + 4}`]);
            const status = await send('GET', url);
            expect([status.status, (await status.json()).nextExpectedRanges]).toEqual([200, [`${size}-${size + 4}`]]);
            const last = await send('PUT', url, new Uint8Array(5).fill(98), { 'Content-Range': `bytes ${size}-${size + 4}/${size + 5}` });
            expect([last.status, (await last.json()).size]).toEqual([201, size + 5]);
            const ended = await send('GET', url);
            expect([ended.status, ...caching(ended)]).toEqual([404, ...contentServer]);
            expect((await ended.json()).error).toEqual({ code: 'itemNotFound', message: 'The upload session was not found' });

            const other = await start();
            const cancel = await send('DELETE', other);
            expect([cancel.status, ...caching(cancel)]).toEqual([204, ...contentServer]);
            const afterCancel = await send('PUT', other, new Uint8Array(5), { 'Content-Range': 'bytes 0-4/5' });
            expect([afterCancel.status, (await afterCancel.json()).error]).toEqual([404, { code: 'itemNotFound', message: 'The resource could not be found.' }]);

            // The url is signed
            const changed = url.slice(0, -1) + (url.endsWith('A') ? 'B' : 'A');
            const tampered = await send('PUT', changed, new Uint8Array(5), { 'Content-Range': 'bytes 0-4/5' });
            expect([tampered.status, ...caching(tampered)]).toEqual([401, 'private', null, null]);
            expect((await tampered.json()).error.innerError.code).toBe('invalidSignature');
        });

        it('should send the download headers of the content server', async () => {
            const file = await upload(randomName('.txt'), 'hello');
            const renamed = (await request('PATCH', item(file.id), { name: 'my file.txt' })).data;
            const guid = renamed.eTag.match(/\{[^}]+\}/)[0];
            const download = await request('GET', item(file.id) + '/content');
            expect(download.text).toBe('hello');
            // The ETag is the eTag of the item, and not the cTag
            expect(download.headers.get('etag')).toBe(renamed.eTag);
            expect(download.headers.get('ctag')).toBe(`${guid},2,1`);
            expect(download.headers.get('accept-ranges')).toBe('bytes');
            expect(download.headers.get('content-disposition')).toBe('attachment;filename*=utf-8\'\'my%20file%2Etxt;filename="my file.txt"');

            const url = (await request('GET', item(file.id))).data['@microsoft.graph.downloadUrl'];
            const range = await fetch(url, { headers: { Range: 'bytes=1-2' } });
            expect([range.status, await range.text()]).toEqual([206, 'el']);
            // Content-Range is not exposed by the content server, so browsers can not read it
            expect(range.headers.get('content-range')).toBe(isBrowser ? null : 'bytes 1-2/5');
        });

        it('should answer preflights like the real API', async () => {
            // Browsers can not send them on their own
            if (isBrowser) return;
            const preflight = (url: string) => fetch(url, {
                method: 'OPTIONS',
                headers: { Origin: 'http://localhost:8080', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-range' }
            });
            const graph = await preflight(`${env.baseUrl}/v1.0${item(folder.id)}`);
            expect(graph.headers.get('access-control-allow-methods')).toBe('DELETE, GET, OPTIONS, POST, PUT, PATCH');
            const url = (await request('POST', byPath(randomName('.bin')) + ':/createUploadSession', {})).data.uploadUrl;
            const session = await preflight(url);
            expect([session.status, session.headers.get('cache-control'), session.headers.get('access-control-max-age')]).toEqual([200, 'private', '2592000']);
            expect(session.headers.get('access-control-allow-methods')).toBe('GET, POST, PUT, DELETE, OPTIONS, HEAD, TRACE, CONNECT, PATCH, MERGE');
            expect((await fetch(url, { method: 'DELETE' })).status).toBe(204);
        });
    });
});
