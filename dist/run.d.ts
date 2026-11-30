import type http from 'http';
export declare function isSafeRunId(value: unknown): value is string;
export interface RunIdOptions {
    runId?: (req: http.IncomingMessage) => string | undefined;
    runIdHeader?: string;
}
export declare function resolveRunId(req: http.IncomingMessage, options: RunIdOptions, onError?: (err: unknown) => void): string;
export declare function clientDisconnectedError(): Error;
export declare function disconnectSignal(res: http.ServerResponse): AbortSignal;
//# sourceMappingURL=run.d.ts.map