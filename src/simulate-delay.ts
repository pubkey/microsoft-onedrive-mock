import { NextFunction, Request, Response } from 'express';

/**
 * Response times in milliseconds: [10th percentile, median, 90th percentile]
 */
type Times = [number, number, number];

/**
 * Measured once against the real Microsoft Graph API with a personal OneDrive
 * (2026-12-21, from a single location, small files, 16 to 48 requests per operation)
 * on an already open connection. The times include the network.
 */
const TIMES = {
    preflight: [8, 9, 10],
    unauthorized: [10, 11, 12],
    // Only errors that are found before OneDrive is asked, like an invalid $filter
    badRequest: [12, 13, 16],
    notFound: [194, 282, 477],
    preconditionFailed: [174, 218, 393],

    get: [184, 242, 369],
    list: [219, 275, 405],
    contentRedirect: [173, 258, 356],
    download: [99, 111, 167],
    delta: [226, 310, 438],
    search: [815, 1039, 1276],
    drive: [263, 592, 758],
    versions: [191, 249, 409],
    thumbnails: [165, 219, 414],
    permissions: [268, 342, 645],

    create: [373, 445, 662],
    uploadCreate: [372, 415, 588],
    uploadUpdate: [350, 440, 494],
    update: [326, 452, 569],
    delete: [242, 283, 421],
    copy: [303, 407, 480],
    createUploadSession: [413, 489, 603],
    uploadSession: [463, 529, 745],

    batchRead: [178, 292, 416],
    batchCreate: [385, 489, 679],
    batchUpdate: [332, 443, 606],
    batchDelete: [232, 310, 472]
} satisfies Record<string, Times>;

type Operation = keyof typeof TIMES;

/**
 * The first part of a batch takes as long as a batch with one part,
 * each additional part adds this time.
 */
const BATCH_PARTS: Record<string, { operation: Operation, additional: number }> = {
    GET: { operation: 'batchRead', additional: 100 },
    POST: { operation: 'batchCreate', additional: 240 },
    PATCH: { operation: 'batchUpdate', additional: 200 },
    PUT: { operation: 'batchUpdate', additional: 200 },
    DELETE: { operation: 'batchDelete', additional: 140 }
};

/** Set on the internal requests of a batch, because only the whole batch is delayed */
export const BATCH_PART_HEADER = 'x-mock-batch-part';

/**
 * Returns a random time with the same distribution as the measured times,
 * without the fastest and the slowest 10%.
 */
function randomTime([p10, p50, p90]: Times): number {
    const random = Math.random() * 2;
    return random < 1
        ? p10 + (p50 - p10) * random
        : p50 + (p90 - p50) * (random - 1);
}

function getOperation(method: string, path: string): Operation | undefined {
    if (method === 'OPTIONS') return 'preflight';
    if (path.startsWith('/download/')) return 'download';
    if (path.startsWith('/v1.0/upload-sessions/')) return 'uploadSession';
    if (/^\/v1\.0\/(me\/drives?|drives\/[^/]+)\/?$/.test(path)) return 'drive';
    if (!path.startsWith('/v1.0/me/drive/')) return undefined;

    // The last part of the path, but not if it is the name of a file in a path like 'items/{id}:/children'
    const isPath = path.includes(':/');
    const action = isPath
        ? path.match(/:\/.+:\/([^/]+)$/)?.[1]
        : path.match(/^\/v1\.0\/me\/drive\/(?:root|items\/[^/]+)\/([^/(]+)/)?.[1];

    switch (action) {
        case 'children': return method === 'POST' ? 'create' : 'list';
        case 'content':
            if (method === 'GET') return 'contentRedirect';
            return isPath ? 'uploadCreate' : 'uploadUpdate';
        case 'delta':
        case 'search':
        case 'versions':
        case 'thumbnails':
        case 'permissions':
        case 'copy':
        case 'createUploadSession':
            return action;
    }
    if (method === 'DELETE') return 'delete';
    return method === 'GET' ? 'get' : 'update';
}

function getDelay(res: Response, operation: Operation | undefined): number {
    const batchMethods: string[] | undefined = res.locals.batchMethods;
    if (batchMethods) {
        const parts = batchMethods.map(method => BATCH_PARTS[method.toUpperCase()]).filter(Boolean);
        if (parts.length === 0) return 0;
        // The slowest kind of operation is the base, all other parts are added
        const slowest = parts.reduce((a, b) => TIMES[b.operation][1] > TIMES[a.operation][1] ? b : a);
        const additional = parts.reduce((sum, part) => sum + part.additional, -slowest.additional);
        return randomTime(TIMES[slowest.operation]) + additional;
    }

    if (res.statusCode === 401) return randomTime(TIMES.unauthorized);
    if (res.locals.errorCode === 'BadRequest') return randomTime(TIMES.badRequest);
    if (!operation) return 0;
    if (res.statusCode === 404) return randomTime(TIMES.notFound);
    if (res.statusCode === 412) return randomTime(TIMES.preconditionFailed);
    return randomTime(TIMES[operation]);
}

/**
 * Delays each response by the time that the real API needs for the same operation.
 * The operation itself runs directly, only its response is held back,
 * because the time also depends on the result.
 */
export function simulateDelay(req: Request, res: Response, next: NextFunction) {
    if (req.headers[BATCH_PART_HEADER]) return next();
    const operation = getOperation(req.method, req.path);
    const originalEnd = res.end as (...args: unknown[]) => Response;
    res.end = ((...args: unknown[]) => {
        setTimeout(() => originalEnd.apply(res, args), getDelay(res, operation));
        return res;
    }) as typeof res.end;
    next();
}
