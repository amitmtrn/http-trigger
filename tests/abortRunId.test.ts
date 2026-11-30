import http from 'http';
import { Flows, SupportedHooks } from '@codeinkit/flows';
import HttpTrigger, { HttpTriggerOptions } from '../src';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    while (!check()) {
        if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
        await sleep(5);
    }
}

async function start(flows: any, options: HttpTriggerOptions = {}, unsafe: Record<string, unknown> = {}) {
    const trigger = new HttpTrigger(flows, unsafe, options);
    trigger.register('GET', 'slow', 'slow');
    trigger.register('GET', 'fast', 'fast');
    trigger.register('GET', 'sse', 'sse');
    const server = trigger.listen(0);
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as { port: number };
    return { trigger, port, base: `http://127.0.0.1:${port}`, stop: () => trigger.close() };
}

/** Opens a request and returns a function that drops the connection, as a client going away does. */
function openRequest(port: number, path: string, onData?: (chunk: string) => void): Promise<{ disconnect: () => void; res?: http.IncomingMessage }> {
    return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path, agent: false });
        req.on('error', () => undefined); // destroying the request is the point of these tests
        const disconnect = () => req.destroy();
        if (onData) {
            req.on('response', (res) => {
                res.setEncoding('utf8');
                res.on('data', onData);
                res.on('error', () => undefined);
                resolve({ disconnect, res });
            });
        } else {
            req.on('socket', (socket) => socket.once('connect', () => resolve({ disconnect })));
        }
    });
}

describe('AbortSignal and runId (real @codeinkit/flows 4 engine)', () => {
    let stop: (() => Promise<void>) | undefined;
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    beforeAll(() => { process.on('unhandledRejection', onRejection); });
    afterAll(() => { process.off('unhandledRejection', onRejection); });
    afterEach(async () => {
        await stop?.(); stop = undefined;
        await sleep(10);
        expect(rejections).toEqual([]);
    });

    it('aborts the signal when the client disconnects mid-flow; the action sees ctx.signal.aborted and later actions do not run', async () => {
        const flows = new Flows();
        const seen: any = { started: false };
        const second = jest.fn((data: object) => data);
        flows.register('slow', [
            async (data: object, unsafe: any, ctx: any) => {
                seen.res = unsafe.res;
                seen.abortedAtStart = ctx.signal.aborted;
                seen.started = true;
                await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
                seen.abortedAfter = ctx.signal.aborted;
                seen.reason = ctx.signal.reason;
                return data;
            },
            second,
        ]);
        const execute = jest.spyOn(flows, 'execute');
        const s = await start(flows); stop = s.stop;

        const client = await openRequest(s.port, '/api/slow');
        await waitFor(() => seen.started);
        expect(seen.abortedAtStart).toBe(false);
        client.disconnect();
        await waitFor(() => seen.abortedAfter !== undefined);

        expect(seen.abortedAfter).toBe(true);
        expect(seen.reason).toBeInstanceOf(Error);
        expect(seen.reason.name).toBe('AbortError');
        // the engine stops between actions and rejects with the reason; the trigger swallows it
        await expect(execute.mock.results[0].value).rejects.toBe(seen.reason);
        expect(second).not.toHaveBeenCalled();
        await sleep(20);
        expect(seen.res.headersSent).toBe(false); // nothing was written to the dead socket
        // the server is still healthy
        flows.register('fast', [() => ({ response: 'ok' })]);
        expect(await (await fetch(`${s.base}/api/fast`)).json()).toBe('ok');
    });

    it('does not abort the signal after a normal response', async () => {
        const flows = new Flows();
        let signal: AbortSignal | undefined;
        let res: http.ServerResponse | undefined;
        flows.register('fast', [(_data: object, unsafe: any, ctx: any) => { signal = ctx.signal; res = unsafe.res; return { response: { ok: true } }; }]);
        const s = await start(flows); stop = s.stop;
        const response = await fetch(`${s.base}/api/fast`, { headers: { connection: 'close' } });
        expect(await response.json()).toEqual({ ok: true });
        await waitFor(() => res!.destroyed); // the response is closed, the listener has run
        expect(signal!.aborted).toBe(false);
        expect(res!.listenerCount('close')).toBe(0);
    });

    it('gives a UUID runId to ctx.runId and to every hook, different per request', async () => {
        const flows = new Flows();
        const fromCtx: string[] = [];
        const fromHooks: Array<[string, string]> = [];
        flows.register('fast', [(_data: object, _unsafe: unknown, ctx: any) => { fromCtx.push(ctx.runId); return { response: 1 }; }]);
        for (const hook of [SupportedHooks.PRE_FLOW, SupportedHooks.PRE_ACTION, SupportedHooks.POST_ACTION, SupportedHooks.POST_FLOW]) {
            flows.hook(hook, (v: { runId: string }) => { fromHooks.push([hook, v.runId]); });
        }
        const s = await start(flows); stop = s.stop;
        const a = await fetch(`${s.base}/api/fast`, { headers: { 'x-flow-trace': 'ignored-by-default' } });
        const b = await fetch(`${s.base}/api/fast`);
        await a.text(); await b.text();
        expect(fromCtx).toHaveLength(2);
        expect(fromCtx[0]).toMatch(UUID);
        expect(fromCtx[1]).toMatch(UUID);
        expect(fromCtx[0]).not.toBe(fromCtx[1]);
        expect(fromHooks.filter(([, id]) => id === fromCtx[0]).map(([h]) => h)).toEqual(['PRE_FLOW', 'PRE_ACTION', 'POST_ACTION', 'POST_FLOW']);
        expect(fromHooks.filter(([, id]) => id === fromCtx[1])).toHaveLength(4);
        expect(a.headers.get('x-run-id')).toBeNull(); // exposeRunId is opt-in
    });

    it('takes the runId from the configured header only when enabled and valid', async () => {
        const flows = new Flows();
        const ids: string[] = [];
        flows.register('fast', [(_data: object, _unsafe: unknown, ctx: any) => { ids.push(ctx.runId); return { response: 1 }; }]);
        const s = await start(flows, { runIdHeader: 'X-Flow-Trace', exposeRunId: true }); stop = s.stop;
        const get = (trace?: string) => fetch(`${s.base}/api/fast`, { headers: trace === undefined ? {} : { 'x-flow-trace': trace } });

        const ok = await get('trace_1.a:b-2');
        expect(ids[0]).toBe('trace_1.a:b-2');
        expect(ok.headers.get('x-run-id')).toBe('trace_1.a:b-2');

        const invalid = ['has space', 'semi;colon', '<script>', 'x'.repeat(129)];
        for (const value of invalid) {
            const res = await get(value);
            const id = ids[ids.length - 1];
            expect(id).toMatch(UUID);
            expect(res.headers.get('x-run-id')).toBe(id);
        }
        await get();
        expect(ids[ids.length - 1]).toMatch(UUID);
        expect(ids).toHaveLength(invalid.length + 2);
    });

    it('prefers the runId option over the header and falls back when it returns nothing or throws', async () => {
        const flows = new Flows();
        const ids: string[] = [];
        flows.register('fast', [(_data: object, _unsafe: unknown, ctx: any) => { ids.push(ctx.runId); return { response: 1 }; }]);
        const s = await start(flows, {
            runIdHeader: 'x-flow-trace',
            runId: (req) => {
                if (req.headers['x-mode'] === 'throw') throw new Error('nope');
                return req.headers['x-mode'] === 'custom' ? `req-${req.headers['x-n']}` : undefined;
            },
        }); stop = s.stop;
        const get = (headers: Record<string, string>) => fetch(`${s.base}/api/fast`, { headers }).then((r) => r.text());
        await get({ 'x-mode': 'custom', 'x-n': '7', 'x-flow-trace': 'trace-1' });
        await get({ 'x-mode': 'none', 'x-flow-trace': 'trace-2' });
        await get({ 'x-mode': 'throw' });
        expect(ids[0]).toBe('req-7');
        expect(ids[1]).toBe('trace-2');
        expect(ids[2]).toMatch(UUID);
    });

    it('stops an SSE-style httpSent flow when the client disconnects', async () => {
        const flows = new Flows();
        const state = { ticks: 0, finished: false, abortedAtEnd: false, writeErrors: 0 };
        flows.register('sse', [async (_data: object, unsafe: any, ctx: any) => {
            const res: http.ServerResponse = unsafe.res;
            res.on('error', () => { state.writeErrors += 1; });
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            while (!ctx.signal.aborted) {
                res.write(`data: ${state.ticks++}\n\n`);
                await sleep(5);
            }
            state.abortedAtEnd = ctx.signal.aborted;
            state.finished = true;
            return { httpSent: true };
        }]);
        const s = await start(flows, { exposeRunId: true }); stop = s.stop;

        const chunks: string[] = [];
        const client = await openRequest(s.port, '/api/sse', (chunk) => chunks.push(chunk));
        expect(client.res!.headers['content-type']).toBe('text/event-stream');
        expect(client.res!.headers['x-run-id']).toMatch(UUID); // set before the flow wrote the head
        await waitFor(() => chunks.join('').includes('data: 2'));
        client.disconnect();
        await waitFor(() => state.finished);

        expect(state.abortedAtEnd).toBe(true);
        const ticksAtStop = state.ticks;
        await sleep(40);
        expect(state.ticks).toBe(ticksAtStop); // the loop really stopped
        expect(state.writeErrors).toBe(0);
    });
});

describe('AbortSignal and runId (engines without the 4th argument)', () => {
    let stop: (() => Promise<void>) | undefined;
    afterEach(async () => { await stop?.(); stop = undefined; });

    /** a flows object in the pre-4 shape: three declared parameters, nothing else read */
    function legacyFlows(action: (input: any, unsafe: any) => any) {
        const calls: any[][] = [];
        return {
            calls,
            flows: {
                execute(flowName: string, input: unknown, unsafe?: unknown): Promise<unknown> {
                    calls.push([flowName, input, unsafe]);
                    return Promise.resolve().then(() => action(input, unsafe));
                },
            },
        };
    }

    it('works with a 3-argument execute and leaves data and scope untouched by default', async () => {
        const legacy = legacyFlows(() => ({ status: 201, response: { ok: true } }));
        const s = await start(legacy.flows, {}, { models: 1 }); stop = s.stop;
        const res = await fetch(`${s.base}/api/fast?x=1`);
        expect(res.status).toBe(201);
        expect(await res.json()).toEqual({ ok: true });
        const [name, input, unsafe] = legacy.calls[0];
        expect(name).toBe('fast');
        expect(Object.keys(input).sort()).toEqual(['headers', 'params', 'query']);
        expect(Object.keys(unsafe).sort()).toEqual(['models', 'req', 'res']);
    });

    it('passes { signal, runId } as the 4th argument only', async () => {
        const execute = jest.fn(async (..._args: any[]) => ({ response: 1 }));
        const s = await start({ execute }); stop = s.stop;
        await (await fetch(`${s.base}/api/fast`)).text();
        const args = execute.mock.calls[0];
        expect(args).toHaveLength(4);
        expect(Object.keys(args[3]).sort()).toEqual(['runId', 'signal']);
        expect(args[3].signal).toBeInstanceOf(AbortSignal);
        expect(args[3].runId).toMatch(UUID);
    });

    it('scopeRunContext puts signal and runId on the unsafe object so a legacy flow can stop on disconnect', async () => {
        const seen: any = {};
        const legacy = legacyFlows(async (_input, unsafe) => {
            seen.runId = unsafe.runId;
            seen.started = true;
            await new Promise<void>((resolve) => unsafe.signal.addEventListener('abort', () => resolve(), { once: true }));
            seen.aborted = unsafe.signal.aborted;
            return { response: 'too late' }; // a legacy engine cannot stop the flow; the trigger must not write this
        });
        const s = await start(legacy.flows, { scopeRunContext: true, runIdHeader: 'x-flow-trace' }); stop = s.stop;
        const req = http.get({ host: '127.0.0.1', port: s.port, path: '/api/slow', agent: false, headers: { 'x-flow-trace': 'abc-123' } });
        req.on('error', () => undefined);
        await waitFor(() => seen.started === true);
        expect(seen.runId).toBe('abc-123');
        const res: http.ServerResponse = legacy.calls[0][2].res;
        req.destroy();
        await waitFor(() => seen.aborted !== undefined);
        expect(seen.aborted).toBe(true);
        await sleep(20);
        expect(res.headersSent).toBe(false);
        expect(res.writableEnded).toBe(false);
    });

    it('a flow that rejects with its own AbortError while the client is still connected is an ordinary 500', async () => {
        const own = Object.assign(new Error('upstream aborted'), { name: 'AbortError' });
        const legacy = legacyFlows(() => { throw own; });
        const s = await start(legacy.flows); stop = s.stop;
        const res = await fetch(`${s.base}/api/fast`);
        expect(res.status).toBe(500);
        expect(await res.json()).toBe('Internal server error');
    });
});
