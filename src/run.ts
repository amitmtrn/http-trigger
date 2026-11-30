import type http from 'http';
import { randomUUID } from 'crypto';

/** Ids taken from a request header must match this: short and made of characters safe for logs and headers. */
const SAFE_RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function isSafeRunId(value: unknown): value is string {
    return typeof value === 'string' && SAFE_RUN_ID.test(value);
}

export interface RunIdOptions {
    runId?: (req: http.IncomingMessage) => string | undefined;
    runIdHeader?: string;
}

/**
 * The id of one request's flow execution: the custom function when it returns a non-empty string,
 * else the request header when enabled and valid, else a random UUID.
 */
export function resolveRunId(req: http.IncomingMessage, options: RunIdOptions, onError?: (err: unknown) => void): string {
    if (options.runId) {
        try {
            const custom = options.runId(req);
            if (typeof custom === 'string' && custom !== '') return custom;
        } catch (err) {
            onError?.(err);
        }
    }
    if (options.runIdHeader) {
        const fromHeader = req.headers[options.runIdHeader.toLowerCase()];
        if (isSafeRunId(fromHeader)) return fromHeader;
    }
    return randomUUID();
}

/** The reason the per-request signal is aborted with: `name === 'AbortError'`, `code === 'ABORT_ERR'`. */
export function clientDisconnectedError(): Error {
    const error = new Error('client disconnected') as Error & { code: string };
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
}

/**
 * An AbortSignal that aborts when the response closes before it was completely written
 * (the client went away). A response that finished normally never aborts it.
 * The listener is a `once('close')`, so it removes itself when the response closes either way.
 */
export function disconnectSignal(res: http.ServerResponse): AbortSignal {
    const controller = new AbortController();
    const abortIfUnfinished = () => {
        if (!res.writableFinished && !controller.signal.aborted) controller.abort(clientDisconnectedError());
    };
    if (res.destroyed) abortIfUnfinished();
    else res.once('close', abortIfUnfinished);
    return controller.signal;
}
