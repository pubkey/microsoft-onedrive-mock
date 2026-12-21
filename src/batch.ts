import * as http from 'http';
import { Request, Response } from 'express';
import { sendBadRequest } from './responses';
import { BATCH_PART_HEADER } from './simulate-delay';

const MAX_BATCH_SIZE = 20;
const RETURNED_HEADERS = ['Cache-Control', 'Content-Type', 'ETag', 'Location', 'Retry-After'];

type BatchPart = {
    id: string;
    method?: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
};

/** Runs a part as a normal request to this server, so that it has the same behavior as without a batch */
function runPart(req: Request, part: BatchPart): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const path = part.url.startsWith('/') ? part.url : `/${part.url}`;
        const headers: http.OutgoingHttpHeaders = {
            authorization: req.headers.authorization,
            ...Object.fromEntries(Object.entries(part.headers || {}).map(([key, value]) => [key.toLowerCase(), value])),
            // Absolute urls in the responses must use the host of the client
            host: req.headers.host,
            [BATCH_PART_HEADER]: 'true'
        };
        let body: Buffer | undefined;
        if (part.body !== undefined && part.body !== null) {
            // Bodies that are not JSON are sent as base64
            body = typeof part.body === 'string'
                ? Buffer.from(part.body, 'base64')
                : Buffer.from(JSON.stringify(part.body));
            headers['content-type'] = headers['content-type'] || 'application/json';
            headers['content-length'] = body.length;
        }

        const request = http.request({
            host: req.socket.localAddress,
            port: req.socket.localPort,
            method: part.method || 'GET',
            path: escapePath(path.startsWith('/v1.0/') ? path : `/v1.0${path}`),
            headers
        }, response => {
            const chunks: Buffer[] = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('error', reject);
            response.on('end', () => {
                const content = Buffer.concat(chunks);
                const isJson = (response.headers['content-type'] || '').includes('application/json');
                const returnedHeaders: Record<string, unknown> = {};
                RETURNED_HEADERS.forEach(name => {
                    const value = response.headers[name.toLowerCase()];
                    if (value) returnedHeaders[name] = value;
                });
                resolve({
                    id: part.id,
                    status: response.statusCode,
                    headers: returnedHeaders,
                    ...(response.statusCode === 204 ? {} : {
                        body: isJson && content.length > 0 ? JSON.parse(content.toString()) : content.toString('base64')
                    })
                });
            });
        });
        request.on('error', reject);
        request.end(body);
    });
}

/** Escapes characters like spaces that are not allowed in a request, and keeps everything that is already encoded */
function escapePath(path: string): string {
    return path.replace(/[^\x21-\x7e]+/g, encodeURIComponent);
}

export const handleBatchRequest = async (req: Request, res: Response) => {
    const requests: BatchPart[] = req.body?.requests;
    if (!Array.isArray(requests) || requests.length === 0) {
        sendBadRequest(res, 'Invalid batch payload format.');
        return;
    }
    if (requests.length > MAX_BATCH_SIZE) {
        sendBadRequest(res, 'Number of requests inside batch exceed the limit.');
        return;
    }
    const ids = new Set<string>();
    for (const part of requests) {
        if (ids.has(part.id)) {
            sendBadRequest(res, `Request Id ${part.id} has to be unique in a batch.`);
            return;
        }
        ids.add(part.id);
    }

    res.locals.batchMethods = requests.map(part => part.method || 'GET');
    const responses = await Promise.all(requests.map(part => runPart(req, part)));
    res.json({ responses });
};
