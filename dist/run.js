"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isSafeRunId = isSafeRunId;
exports.resolveRunId = resolveRunId;
exports.clientDisconnectedError = clientDisconnectedError;
exports.disconnectSignal = disconnectSignal;
const crypto_1 = require("crypto");
const SAFE_RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
function isSafeRunId(value) {
    return typeof value === 'string' && SAFE_RUN_ID.test(value);
}
function resolveRunId(req, options, onError) {
    if (options.runId) {
        try {
            const custom = options.runId(req);
            if (typeof custom === 'string' && custom !== '')
                return custom;
        }
        catch (err) {
            onError?.(err);
        }
    }
    if (options.runIdHeader) {
        const fromHeader = req.headers[options.runIdHeader.toLowerCase()];
        if (isSafeRunId(fromHeader))
            return fromHeader;
    }
    return (0, crypto_1.randomUUID)();
}
function clientDisconnectedError() {
    const error = new Error('client disconnected');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
}
function disconnectSignal(res) {
    const controller = new AbortController();
    const abortIfUnfinished = () => {
        if (!res.writableFinished && !controller.signal.aborted)
            controller.abort(clientDisconnectedError());
    };
    if (res.destroyed)
        abortIfUnfinished();
    else
        res.once('close', abortIfUnfinished);
    return controller.signal;
}
//# sourceMappingURL=run.js.map