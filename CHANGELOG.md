# Changelog

## 2.1.0

Additive; nothing changes for existing callers.

- Every flow execution gets an `AbortSignal` that aborts when the client disconnects before
  the response finished (reason: an `Error` named `AbortError`, `code: 'ABORT_ERR'`), and a
  run id. Both are passed as the 4th argument of `flows.execute(name, input, scope, { signal, runId })`;
  `@codeinkit/flows` 4 exposes them to actions as `ctx.signal` / `ctx.runId` and puts the run
  id in hook payloads. Engines with a 3-argument `execute` ignore the argument.
- New options, all off by default:
  - `runId: (req) => string` — custom run id.
  - `runIdHeader` — take the run id from a request header (e.g. `x-flow-trace`) when its value
    is 1–128 characters of `A-Z a-z 0-9 . _ : -`; otherwise a random UUID is used.
  - `exposeRunId` — send the run id back as `X-Run-Id`.
  - `scopeRunContext` — also put `signal` and `runId` on the per-request unsafe object, for
    engines older than flows 4. Opt-in because flows 4 rejects scope keys that collide with ports.
- After a client disconnect the trigger no longer tries to write a response, and a flow that
  rejects because of it is logged at debug level instead of being mapped to a 500.
- `FlowsLike` and `FlowExecuteOptions` types are exported.
- `@codeinkit/flows@4.0.0-alpha.1` added as a devDependency for tests against the real engine.

## 2.0.0

Split into modules, options object, `handlers` hook, tests. See "Upgrading from 1.x" in the README.
