/**
 * Sends the same requests to the mock and to the real Microsoft Graph API,
 * once from Node.js and once from Chromium, and writes the differences to compare-results/.
 *
 * Usage: npm run compare [-- mock|real] [-- --only=headers,uploads]
 * The real API needs ONEDRIVE_TOKEN in .ENV (scope Files.ReadWrite).
 * Everything happens in one folder that is deleted at the end.
 */
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { chromium } from 'playwright';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'compare-results');

/**
 * Runs in Node.js and in the browser, so it must not use anything from outside.
 */
async function probe({ base, token, only, isBrowser }) {
    const results = {};
    const run = Math.random().toString(36).slice(2, 8);
    const origin = 'http://localhost:8080';

    async function call(name, method, url, body, headers = {}, options = {}) {
        const h = { ...(options.noAuth ? {} : { Authorization: `Bearer ${token}` }), ...headers };
        // Browsers send their own origin
        if (!isBrowser) h.Origin ??= origin;
        let send = body;
        if (body !== undefined && typeof body === 'object' && !(body instanceof Uint8Array)) {
            send = JSON.stringify(body);
            h['Content-Type'] ??= 'application/json';
        }
        const started = Date.now();
        let res;
        try {
            res = await fetch(url.startsWith('http') ? url : `${base}/v1.0${url}`, { method, headers: h, body: send, redirect: options.redirect || 'follow' });
        } catch (e) {
            if (name) results[name] = { request: `${method} ${url}`, error: String(e.message || e) };
            return { status: 0 };
        }
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { /* no json */ }
        const result = {
            request: `${method} ${url.replace(base, '<base>')}`,
            status: res.status,
            ms: Date.now() - started,
            headers: Object.fromEntries([...res.headers].sort()),
            body: json ?? text.slice(0, 300)
        };
        if (name) results[name] = result;
        return { ...result, json, location: res.headers.get('location') };
    }
    const note = (name, value) => { results[name] = { value }; };

    const top = await call('create test folder', 'POST', '/me/drive/root/children', { name: `mock-compare-${run}`, folder: {} });
    const F = top.json?.id;
    if (!F) return { ...results, 'no test folder': { value: top.status } };
    const item = id => `/me/drive/items/${id}`;
    const byPath = name => `/me/drive/items/${F}:/${name}:`;

    const sections = {
        async headers() {
            const file = await call('upload new', 'PUT', `${byPath('a.json')}/content`, '{"a":1}', { 'Content-Type': 'application/json' });
            const id = file.json?.id;
            const etag = file.json?.eTag;
            await call('upload replace', 'PUT', `${byPath('a.json')}/content`, '{"a":2}', { 'Content-Type': 'application/json' });
            await call('get item', 'GET', item(id));
            await call('get item select', 'GET', `${item(id)}?$select=id,name`);
            await call('get item select etag', 'GET', `${item(id)}?$select=id,eTag`);
            await call('get by path', 'GET', byPath('a.json'));
            await call('list children', 'GET', `${item(F)}/children`);
            await call('list children select', 'GET', `${item(F)}/children?$select=id,name&$top=1`);
            await call('get drive', 'GET', '/me/drive');
            await call('get root', 'GET', '/me/drive/root');
            await call('search', 'GET', `${item(F)}/search(q='a')`);
            await call('delta', 'GET', `/me/drive/root/delta?token=latest`);
            const folder = await call('create folder', 'POST', `${item(F)}/children`, { name: 'sub', folder: {} });
            await call('patch', 'PATCH', item(folder.json?.id), { name: 'sub2' });
            await call('If-None-Match current etag', 'GET', item(id), undefined, { 'If-None-Match': (await call('', 'GET', item(id))).json?.eTag });
            await call('If-Match old etag', 'PATCH', item(id), { name: 'b.json' }, { 'If-Match': etag });
            await call('delete', 'DELETE', item(folder.json?.id));
            await call('copy', 'POST', `${item(id)}/copy`, { name: 'copy.json' });
        },
        async downloads() {
            const file = await call('', 'PUT', `${byPath('d.txt')}/content`, 'hello', { 'Content-Type': 'text/plain' });
            const id = file.json?.id;
            if (!isBrowser) await call('content redirect', 'GET', `${item(id)}/content`, undefined, {}, { redirect: 'manual' });
            await call('content', 'GET', `${item(id)}/content`);
            await call('content by path', 'GET', `${byPath('d.txt')}/content`);
            const meta = await call('', 'GET', item(id));
            const url = meta.json?.['@microsoft.graph.downloadUrl'];
            if (url) {
                await call('download url', 'GET', url, undefined, {}, { noAuth: true });
                await call('download url range', 'GET', url, undefined, { Range: 'bytes=1-2' }, { noAuth: true });
                await call('download url with token', 'GET', url);
            }
            await call('content of folder', 'GET', `${item(F)}/content`);
        },
        async errors() {
            await call('404 item', 'GET', item('doesnotexist'));
            await call('404 path', 'GET', byPath('missing.json'));
            await call('no token', 'GET', item(F), undefined, {}, { noAuth: true });
            await call('invalid token', 'GET', item(F), undefined, { Authorization: 'Bearer invalid' });
            await call('unknown segment', 'GET', `${item(F)}/foo`);
            await call('invalid json', 'POST', `${item(F)}/children`, '{invalid', { 'Content-Type': 'application/json' });
            await call('conflict', 'POST', `${item(F)}/children`, { name: 'c', folder: {}, '@microsoft.graph.conflictBehavior': 'fail' })
                .then(() => call('conflict', 'POST', `${item(F)}/children`, { name: 'c', folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }));
            await call('invalid select', 'GET', `${item(F)}?$select=foo,,`);
            await call('If-Match wrong', 'PATCH', item(F), { description: 'x' }, { 'If-Match': '"{00000000-0000-0000-0000-000000000000},1"' });
        },
        async uploads() {
            const session = await call('session create', 'POST', `${byPath('big.bin')}/createUploadSession`, {});
            const url = session.json?.uploadUrl;
            if (!url) return;
            const size = 327680;
            const chunk = new Uint8Array(size).fill(97);
            await call('session chunk', 'PUT', url, chunk, { 'Content-Range': `bytes 0-${size - 1}/${size + 5}` }, { noAuth: true });
            await call('session status', 'GET', url, undefined, {}, { noAuth: true });
            await call('session last chunk', 'PUT', url, new Uint8Array(5).fill(98), { 'Content-Range': `bytes ${size}-${size + 4}/${size + 5}` }, { noAuth: true });
            await call('session after end', 'GET', url, undefined, {}, { noAuth: true });
            const other = await call('', 'POST', `${byPath('cancel.bin')}/createUploadSession`, {});
            if (other.json?.uploadUrl) {
                await call('session cancel', 'DELETE', other.json.uploadUrl, undefined, {}, { noAuth: true });
                await call('session after cancel', 'PUT', other.json.uploadUrl, new Uint8Array(5), { 'Content-Range': 'bytes 0-4/5' }, { noAuth: true });
            }
            await call('session wrong range', 'PUT', url.replace(/.$/, 'x'), new Uint8Array(5), { 'Content-Range': 'bytes 0-4/5' }, { noAuth: true });
            if (!isBrowser) {
                const third = await call('', 'POST', `${byPath('pre.bin')}/createUploadSession`, {});
                if (third.json?.uploadUrl) {
                    await call('preflight session', 'OPTIONS', third.json.uploadUrl, undefined, { 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-range' }, { noAuth: true });
                    await call('', 'DELETE', third.json.uploadUrl, undefined, {}, { noAuth: true });
                }
            }
        },
        async batch() {
            const file = await call('', 'PUT', `${byPath('batch.json')}/content`, '{}', { 'Content-Type': 'application/json' });
            const res = await call('batch', 'POST', '/$batch', {
                requests: [
                    { id: '1', method: 'GET', url: `${item(file.json?.id)}?$select=id,name` },
                    { id: '2', method: 'GET', url: item('doesnotexist') }
                ]
            });
            note('batch part headers', (res.json?.responses || []).sort((a, b) => a.id - b.id).map(r => ({ id: r.id, status: r.status, headers: r.headers })));
            await call('batch invalid', 'POST', '/$batch', { requests: 'x' });
        },
        async preflights() {
            if (isBrowser) return;
            const pre = (name, url, method, headers) => call(name, 'OPTIONS', url, undefined, { 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers }, { noAuth: true });
            await pre('preflight item patch', item(F), 'PATCH', 'authorization,content-type,if-match');
            await pre('preflight content put', `${byPath('x.json')}/content`, 'PUT', 'authorization,content-type');
            await pre('preflight batch', '/$batch', 'POST', 'authorization,content-type');
            await pre('preflight unknown', '/foo', 'GET', 'authorization');
        }
    };

    try {
        for (const [name, fn] of Object.entries(sections)) {
            if (only && !only.includes(name)) continue;
            try { await fn(); } catch (e) { results[`section ${name} failed`] = { value: String(e.stack || e).slice(0, 600) }; }
        }
    } finally {
        const end = await call('', 'DELETE', item(F));
        results['cleanup status'] = { value: end.status };
    }
    return results;
}

function startMock() {
    createRequire(import.meta.url)('ts-node').register({ transpileOnly: true, cwd: root });
    const { startServer } = createRequire(import.meta.url)('../src/index.ts');
    return new Promise(resolve => {
        const server = startServer(0, '127.0.0.1');
        server.on('listening', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
    });
}

// Values that are different on every run
const VOLATILE = /^(date|content-length|request-id|client-request-id|x-ms-ags-diagnostic|x-ms-resource-unit|strict-transport-security|connection|keep-alive|transfer-encoding|odata-version|x-cache|x-msedge-ref|x-ms-correlation-id|x-ms-request-id|ms-cv|x-msnserver|x-sharepointhealthscore|x-spiislatency|sprequestguid|x-asmversion|x-networkstatistics|x-ms-diagnostics|p3p|x-content-type-options|x-ms-environment)$/i;
export function comparable(entry) {
    return JSON.parse(JSON.stringify(entry ?? { missing: true }, (k, v) => {
        if (k === 'ms' || k === 'request' || VOLATILE.test(k)) return undefined;
        if (k === 'expires' && typeof v === 'string' && !/^-1$|1970|1990/.test(v)) return '<now>';
        if (/^access-control-(expose|allow)-headers$/.test(k) && typeof v === 'string') {
            return [...new Set(v.split(',').map(h => h.trim().toLowerCase()))].sort().join(',');
        }
        if (typeof v === 'string') {
            return v
                .replace(/\{[0-9A-F-]{36}\},\d+/gi, '<etag>')
                .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z?/g, '<time>')
                .replace(/https?:\/\/[^\s"]+/g, '<url>');
        }
        return v;
    }));
}

async function main() {
    const targets = process.argv.slice(2).filter(a => a === 'mock' || a === 'real');
    const only = process.argv.find(a => a.startsWith('--only='))?.slice(7).split(',');
    const all = targets.length ? targets : ['mock', 'real'];
    dotenv.config({ path: path.join(root, '.ENV'), quiet: true });
    fs.mkdirSync(outDir, { recursive: true });

    const { server, base } = await startMock();
    const page = http.createServer((req, res) => res.setHeader('Content-Type', 'text/html').end('<title>compare</title>'));
    await new Promise(r => page.listen(0, 'localhost', r));
    const browser = await chromium.launch();
    try {
        // One after the other, the real API has a rate limit
        for (const target of all) {
            for (const where of ['node', 'browser']) {
                const args = target === 'real'
                    ? { base: 'https://graph.microsoft.com', token: (process.env.ONEDRIVE_TOKEN || '').trim(), only, isBrowser: where === 'browser' }
                    : { base, token: 'valid-token', only, isBrowser: where === 'browser' };
                let result;
                if (where === 'node') {
                    result = await probe(args);
                } else {
                    const tab = await browser.newPage();
                    await tab.goto(`http://localhost:${page.address().port}/`);
                    result = await tab.evaluate(`(${probe.toString()})(${JSON.stringify(args)})`);
                }
                fs.writeFileSync(path.join(outDir, `${target}-${where}.json`), JSON.stringify(result, null, 2));
                console.log(`${target} ${where}: ${Object.keys(result).length} results, cleanup ${result['cleanup status']?.value}`);
            }
        }
    } finally {
        await browser.close();
        page.close();
        server.close();
    }

    for (const where of ['node', 'browser']) {
        const read = target => {
            const file = path.join(outDir, `${target}-${where}.json`);
            return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
        };
        const mock = read('mock'), real = read('real');
        if (!mock || !real) continue;
        const names = [...new Set([...Object.keys(real), ...Object.keys(mock)])];
        const different = names.filter(n => JSON.stringify(comparable(mock[n])) !== JSON.stringify(comparable(real[n])));
        fs.writeFileSync(path.join(outDir, `diff-${where}.json`), JSON.stringify(Object.fromEntries(different.map(n => [n, { real: real[n], mock: mock[n] }])), null, 2));
        console.log(`${where}: ${different.length} of ${names.length} results are different, see compare-results/diff-${where}.json`);
    }
    process.exit(0);
}

main();
