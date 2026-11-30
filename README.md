# @codeinkit/http-trigger

Turns HTTP requests into [`@codeinkit/flows`](https://www.npmjs.com/package/@codeinkit/flows) executions.
A flow file opts in by exporting a trigger; the server maps the route to the flow, runs it with
the request, and writes the result back.

```ts
// src/flows/story/get_story.ts  → flow name "story/get_story"
export const triggers = [{ type: 'http', method: 'GET', path: 'stories/:id' }];
export default [getUser, loadStory, formatResponse];

async function loadStory(data: { params: { id: string }; query: Record<string, string>; headers: IncomingHttpHeaders }, unsafe: { models: any }) {
  const story = await unsafe.models.Story.findById(data.params.id);
  if (!story) throw new HttpError(404, 'Story not found');
  return { ...data, story };
}
function formatResponse(data: { story: unknown }) {
  return { status: 200, response: { story: data.story } };
}
```

```ts
import HttpTrigger from '@codeinkit/http-trigger';

const http = new HttpTrigger(flows, unsafe, {
  cors: { origin: ['https://app.example'], credentials: true },
  staticPath: path.join(__dirname, 'static'),      // SPA: unknown GET → index.html
  handlers: [healthProbe, wellKnownFiles],          // run before static files and routes
});
await http.registerFolder(path.join(__dirname, 'src/flows'));
http.listen(3000);
```

## What a flow receives and returns

| | |
|---|---|
| `data` | `{ params, query, headers }` — `params` from `:segments`, `query` from the query string |
| `unsafe` | `{ ...unsafe, req, res }` — a fresh copy per request; writing into it never leaks to other requests |
| return | `{ status?, response?, headers?, redirect?, httpSent? }` |
| `ctx` | with `@codeinkit/flows` 4: `ctx.signal` (aborts when the client disconnects) and `ctx.runId` — see [Cancellation and run ids](#cancellation-and-run-ids) |

`response` is JSON-encoded. `{ type: 'Buffer', data }` (a serialised Buffer) is sent raw.
`redirect` sends a 302. `httpSent: true` means the flow wrote the response itself.

Throw `HttpError(status, description)` from any action to end the request with that status;
the body is the description string. Pass `{ response }` to send a JSON body instead:

```ts
throw new HttpError(401, 'Session expired', { response: { success: false, reason: 'expired' } });
```

Any other thrown error is a `500` with the body `"Internal server error"`.

## Options

| option | default | meaning |
|---|---|---|
| `cors` | allow `*` | `CorsOptions` or `false` for none. `origin` may be `'*'`, one origin, a list, or `true` (echo) |
| `securityHeaders` | strict | HSTS, nosniff, `X-Frame-Options: DENY`, referrer and permissions policies; `false` for none |
| `staticPath` | – | folder served for GET/HEAD outside the API prefix; unknown paths get its `index.html` |
| `apiPrefix` | `/api` | prefix every route is registered under |
| `handlers` | `[]` | `(req, res) => boolean \| Promise<boolean>`, tried in order before anything else; `true` = handled |
| `notFoundFlow` | `not-found` | flow executed for an unknown API route |
| `runId` | – | `(req) => string`, a custom run id per request; an empty result or a throw falls through to the next source |
| `runIdHeader` | – (off) | request header to take the run id from, e.g. `'x-flow-trace'`; used only when the value is valid (see below) |
| `exposeRunId` | `false` | send the run id back as the `X-Run-Id` response header |
| `scopeRunContext` | `false` | also put `signal` and `runId` on the per-request `unsafe` object (for flows < 4) |

## Cancellation and run ids

Every request gets an `AbortSignal` and a run id, passed to the engine as the 4th argument:
`flows.execute(flowName, { params, query, headers }, { ...unsafe, req, res }, { signal, runId })`.
With `@codeinkit/flows` 4 they reach every action as `ctx.signal` and `ctx.runId`, and the
run id is part of every hook payload.

```ts
async function streamEvents(data: unknown, unsafe: { res: ServerResponse }, ctx: ActionContext) {
  unsafe.res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for await (const event of events({ signal: ctx.signal })) {   // stops when the client leaves
    unsafe.res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  if (!ctx.signal.aborted) unsafe.res.end();
  return { httpSent: true };
}
```

**The signal** aborts when the response closes before it was completely written, which means
the client went away. A response that finished normally never aborts it. The reason is an
`Error` with `name === 'AbortError'` and `code === 'ABORT_ERR'`, so it can be handed straight
to `fetch`, database drivers and timers that accept a signal.

- The engine checks the signal before every action: after a disconnect the remaining actions
  do not run and `execute` rejects with the reason. It cannot interrupt an action that is
  already running; a long action should watch `ctx.signal` itself.
- After a disconnect the trigger writes nothing to the response, whatever the flow returned
  or threw, and logs the outcome under `DEBUG=http-trigger` instead of treating it as an error.
- An `AbortError` thrown by a flow while the client is still connected (its own timeout, an
  upstream abort) is not special: it is a `500` like any other error.
- The signal covers flow executions only; `handlers` and static files are not affected.

**The run id** is, in order: the `runId` option's result when it is a non-empty string; the
`runIdHeader` request header when that option is set and the value is 1–128 characters of
`A-Z a-z 0-9 . _ : -`; otherwise `crypto.randomUUID()`. A missing, repeated, too long or
otherwise invalid header value is ignored, since it ends up in logs. The `runId` function is
trusted and its result is not validated; with `exposeRunId`, a result that is not a legal
header value is simply not sent.

```ts
new HttpTrigger(flows, unsafe, { runIdHeader: 'x-flow-trace', exposeRunId: true });
flows.hook(SupportedHooks.EXCEPTION, ({ runId, flowName, error }) => logger.error({ runId, flowName, error }));
```

A browser on another origin can read `X-Run-Id` only if your CORS setup lists it in
`Access-Control-Expose-Headers`, and can send a custom trace header only if it is in
`cors.allowedHeaders`.

### Compatibility

- `data` is still `{ params, query, headers }` and `unsafe` is still `{ ...unsafe, req, res }`.
  Nothing is added to either by default.
- Engines whose `execute` takes three arguments (`@codeinkit/flows` < 4, or your own object)
  ignore the 4th one and keep working unchanged; they get no `ctx.signal` / `ctx.runId`.
- For those engines, `scopeRunContext: true` adds `unsafe.signal` and `unsafe.runId`. It is
  opt-in because `@codeinkit/flows` 4 rejects an execution whose scope has a key that is also
  a port: an app with a port named `signal` or `runId` would break. With flows 4, use `ctx`.
- A legacy engine cannot stop a flow between actions. The flow runs to its end unless an
  action checks `unsafe.signal`; its result is then dropped, not written to a closed socket.

## Body parsing

Put one of these first in a flow that reads a body:

```ts
import { handleJson, handleUrlEncodedExtended } from '@codeinkit/http-trigger';
export default [handleJson, getUser, createStory];   // data.body is the parsed JSON
```

`handleJson` rejects malformed JSON with a 400. `readBody(req, maxBytes?)` is exported for
custom parsers.

## Registering routes

`registerFolder(folder)` walks the folder, imports every `.js`/`.ts` file, and registers each
`{ type: 'http' }` entry of its `triggers` export. The flow name is the file path relative to
the folder without its extension — the same name `flows.registerFolder` gives it. `path`
defaults to that name; `method` defaults to `GET`. Triggers of other types (for example the
`interval` and `queue` triggers of `@codeinkit/worker-trigger`) are ignored here.

`register(method, path, flowName)` adds a route by hand. `routes()` lists them.

## Upgrading from 1.x

The positional constructor `(flows, unsafe, cors, staticPath, securityHeaders)` still works
and is deprecated. What changed:

- `handlers` replaces patching the private `serveStaticFile`.
- `handleJson` throws `HttpError(400)` on malformed JSON instead of a bare parse error.
- `HttpError` can carry a JSON `response` and `headers`.
- Static files are read asynchronously, `HEAD` is honoured, and more media types are mapped.
- `close()` stops the server.
