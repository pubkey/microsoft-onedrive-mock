import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Starts its own servers because simulateDelay is an option of startServer().
 * A server cannot be started in the browser.
 */
describe.skipIf(typeof window !== 'undefined')('simulateDelay', () => {
    const servers: Server[] = [];
    let delayed: string;
    let normal: string;

    async function start(simulateDelay?: boolean): Promise<string> {
        const { startServer } = await import('../src/index');
        const server = startServer(0, '127.0.0.1', { simulateDelay });
        servers.push(server);
        if (!server.listening) {
            await new Promise<void>(resolve => server.once('listening', () => resolve()));
        }
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1.0`;
    }

    async function request(baseUrl: string, method: string, path: string, body?: string, token = 'valid-token') {
        const start = performance.now();
        const res = await fetch(baseUrl + path, {
            method,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body,
            redirect: 'manual'
        });
        const text = await res.text();
        return { status: res.status, data: text ? JSON.parse(text) : undefined, time: performance.now() - start };
    }

    // Timers can fire slightly early, and a busy machine answers later
    function expectTime(time: number, min: number, max: number) {
        expect(time).toBeGreaterThanOrEqual(min - 5);
        expect(time).toBeLessThan(max + 400);
    }

    const randomName = () => 'delay-' + Math.random().toString(36).substring(2);
    const create = (baseUrl: string) =>
        request(baseUrl, 'POST', '/me/drive/items/root/children', JSON.stringify({ name: randomName(), file: {} }));

    beforeAll(async () => {
        delayed = await start(true);
        normal = await start();
    });

    afterAll(() => {
        servers.forEach(server => server.close());
    });

    it('should not delay by default', async () => {
        const res = await create(normal);
        expect(res.status).toBe(201);
        expect(res.time).toBeLessThan(370);
    });

    it('should delay each operation by its own time', async () => {
        const created = await create(delayed);
        expect(created.status).toBe(201);
        expectTime(created.time, 373, 662);
        const path = `/me/drive/items/${created.data.id}`;
        const upload = await request(delayed, 'PUT', path + '/content', '{"a":1}');
        expectTime(upload.time, 350, 494);
        const [get, list, content] = await Promise.all([
            request(delayed, 'GET', path),
            request(delayed, 'GET', '/me/drive/items/root/children'),
            request(delayed, 'GET', path + '/content')
        ]);
        expectTime(get.time, 184, 369);
        expectTime(list.time, 219, 405);
        expect(content.status).toBe(302);
        expectTime(content.time, 173, 356);
        const deleted = await request(delayed, 'DELETE', path);
        expect(deleted.status).toBe(204);
        expectTime(deleted.time, 242, 421);
    });

    it('should use the times of failed requests', async () => {
        const [unauthorized, notFound] = await Promise.all([
            request(delayed, 'GET', '/me/drive/root', undefined, 'wrong'),
            request(delayed, 'GET', `/me/drive/items/root:/${randomName()}`)
        ]);
        expect(unauthorized.status).toBe(401);
        expectTime(unauthorized.time, 10, 12);
        expect(notFound.status).toBe(404);
        expectTime(notFound.time, 194, 477);
    });

    it('should delay a batch by the number of its parts', async () => {
        const requests = new Array(10).fill(0).map((_, i) => ({ id: String(i), method: 'GET', url: '/me/drive/root' }));
        const res = await request(delayed, 'POST', '/$batch', JSON.stringify({ requests }));
        expect(res.data.responses).toHaveLength(10);
        expectTime(res.time, 178 + 9 * 100, 416 + 9 * 100);
    });
});
