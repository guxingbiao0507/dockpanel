# DockPanel Plus: Workers runtime

A single container that runs Cloudflare-Workers-compatible code on a panel node.
The panel (Rust) writes `/data/manifest.json`, uploads worker sources under
`/data/workers/`, proxies each worker's domain to the data port with nginx and
drives the service through a small HTTP control API.

Everything in this document is the contract the Rust side codes against.

| File | Purpose |
| --- | --- |
| `server.mjs` | The service (Node 22 ESM, single file, no build step) |
| `cf-deploy.mjs` | Helper that deploys a Worker or Pages project to real Cloudflare with wrangler |
| `package.json`, `package-lock.json` | Exact pinned dependencies |
| `Dockerfile` | Image build |

Pinned versions: `wrangler 4.177.0`, `miniflare 5.20261217.1`, `workerd 1.20261217.1`,
`esbuild 0.28.2`, base image `node:22-bookworm-slim` (wrangler needs Node >= 22.19).

## Architecture in one paragraph

`server.mjs` is a supervisor. For **each worker** it starts **one Miniflare
instance** (one `workerd` process) listening on a random loopback port with its
own state directory. A plain Node HTTP server on the data port reads
`X-Dpplus-Worker`, and reverse-proxies the raw HTTP exchange (or WebSocket
upgrade) to that worker's `workerd` socket. Miniflare 5's entry worker rebuilds
the original URL from `X-Forwarded-Proto` + `Host`, so the proxy only has to set
those headers; it never buffers bodies.

Why one instance per worker rather than one `workerd` for everything:

- a worker that fails to start, or crashes `workerd`, cannot affect the others;
- `POST /reload` restarts only the workers that changed, the rest are not touched at all;
- console output is attributable to a worker (a shared `workerd` does not say which worker logged);
- state lives in `/data/state/<name>/` exactly, one directory per worker.

The price is memory: about 45-60 MB of real (PSS) memory per worker, on top of
about 100 MB for the supervisor. See "Measured numbers".

Service bindings between workers cross instances through Miniflare's dev
registry (a private directory inside the container). Both `fetch()` and RPC
method calls work, and a target that is restarted or added later is picked up
without restarting the caller.

## Build and run

```sh
docker build -t dpplus/workers-runtime:0.2.0 .
# optional: --build-arg BASE_IMAGE=... --build-arg NPM_REGISTRY=https://registry.npmjs.org
```

The lock file records `registry.npmjs.org` URLs; npm rewrites them to
`NPM_REGISTRY` (default `https://registry.npmmirror.com`) at install time. The
build needs no `apt`: the CA bundle `workerd` requires is exported from Node's
built-in root store.

```sh
mkdir -p /var/lib/dockpanel/plus/workers/{workers,build,state,logs}
chown -R 1000:1000 /var/lib/dockpanel/plus/workers/{build,state,logs}

docker run -d --name dpplus-workers \
  --restart unless-stopped \
  --user 1000:1000 \
  -p 127.0.0.1:8787:8787 \
  -p 127.0.0.1:8788:8788 \
  -v /var/lib/dockpanel/plus/workers:/data \
  -e DPPLUS_CONTROL_TOKEN=<random secret> \
  dpplus/workers-runtime:0.2.0
```

- The process runs as uid 1000 (`node`). `build/`, `state/` and `logs/` must be
  writable by it; `manifest.json` and `workers/` only need to be readable.
- Publish both ports on `127.0.0.1` only. The data port trusts its headers.
- `DPPLUS_CONTROL_TOKEN` is optional but recommended: other containers on the
  same Docker bridge can reach the container's port 8788 directly.
- `docker stop` (SIGTERM) shuts down gracefully in under 10 s; the default stop
  timeout is enough.
- Resource limits (`--memory`, `--cpus`) are up to the panel; there are no
  per-worker limits inside the container.

### Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `DPPLUS_DATA_DIR` | `/data` | Data directory |
| `DPPLUS_CONTROL_TOKEN` | empty | When set, every control request except `GET /healthz` needs `Authorization: Bearer <token>` |
| `DPPLUS_BIND` | `0.0.0.0` | Listen address for both ports (inside the container) |
| `DPPLUS_LOG_MAX_BYTES` | `5242880` | Size cap of each `/data/logs/<name>.log` before rotation |
| `DPPLUS_LOG_BUFFER_LINES` | `1000` | In-memory log lines kept per worker |
| `DPPLUS_START_TIMEOUT_MS` | `30000` | Max time for one worker to start |
| `DPPLUS_BUILD_TIMEOUT_MS` | `60000` | Max time for one esbuild bundle |

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Graceful shutdown (SIGTERM / SIGINT) |
| 1 | Unexpected fatal error during boot |
| 2 | `/data` (or `build/`, `state/`, `logs/` in it) is missing or not writable |
| 3 | Could not bind the data or control port |

A missing or invalid `manifest.json` is **not** fatal: the service starts with
no workers, reports the problem in `GET /status` (`manifest.error`) and waits
for `POST /reload`. Signals: `SIGTERM`/`SIGINT` stop, `SIGHUP` is the same as
`POST /reload`.

Stdout carries one JSON object per line for lifecycle events, always with `ts`
and `event`: `starting`, `data_dir_ok`, `listening`, `ready`, `reload`,
`reload_rejected`, `manifest_error`, `worker_started`, `worker_error`,
`worker_rolled_back`, `worker_disabled`, `worker_removed`,
`worker_runtime_restarted`, `scheduled`, `shutdown_begin`, `shutdown_complete`,
`fatal`, plus a few `*_error` diagnostics.

## Directory layout (`/data`)

```
/data/manifest.json            written by the panel (write to a temp file and rename)
/data/workers/<name>/...       uploaded sources, any layout; the manifest points into it
/data/build/<name>/            last successful build: worker.mjs, __dpplus_entry.mjs, wasm/*, meta.json
/data/state/<name>/{kv,d1,r2,do,cache}/   persistent binding state (SQLite files and blobs)
/data/logs/<name>.log          JSON lines; <name>.log.1 is the single rotated copy
/data/logs/_runtime.log        the supervisor's own lifecycle events
```

`build/<name>` is deleted when a worker is removed from the manifest.
`state/<name>` and `logs/<name>.log*` are **kept**: deleting a worker's data is
the panel's decision. Never edit `state/` while the worker is running.

## Manifest

```json
{
  "port": 8787,
  "control_port": 8788,
  "workers": [
    {
      "name": "hello",
      "enabled": true,
      "entry": "/data/workers/hello/current/index.js",
      "bundle": true,
      "compatibility_date": "2026-01-01",
      "compatibility_flags": ["nodejs_compat"],
      "vars": { "KEY": "value", "LIMITS": { "max": 10 } },
      "kv": ["MY_KV"],
      "d1": ["DB"],
      "r2": ["BUCKET"],
      "durable_objects": [{ "name": "COUNTER", "class_name": "Counter" }],
      "services": [{ "binding": "API", "worker": "other", "entrypoint": null }],
      "assets": "/data/workers/hello/current/assets",
      "crons": ["*/5 * * * *"]
    }
  ]
}
```

Top level:

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `port` | int | 8787 | Data port. Read **once at boot**; a change needs a container restart (reload reports a warning) |
| `control_port` | int | 8788 | Same |
| `workers` | array | `[]` | |

Per worker (only `name` and `entry` are required):

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `name` | string | required | `^[a-z0-9][a-z0-9_-]{0,62}$`, unique. This is the `X-Dpplus-Worker` value and the state directory name |
| `enabled` | bool | `true` | `false` stops the worker; state `disabled`, data plane answers 503 |
| `entry` | string | required | Absolute path under `/data`. May be omitted only for an assets-only worker |
| `bundle` | bool | `true` | `true`: esbuild bundles the entry. `false`: the file is used as-is and must be one self-contained ES module |
| `compatibility_date` | string | `2026-01-01` | `YYYY-MM-DD` |
| `compatibility_flags` | string[] | `[]` | e.g. `nodejs_compat` |
| `vars` | object | `{}` | String values become text bindings, anything else a JSON binding. Secrets go here too |
| `kv` | string[] | `[]` | Binding names; each gets its own namespace |
| `d1` | string[] | `[]` | Binding names; each gets its own SQLite database |
| `r2` | string[] | `[]` | Binding names; each gets its own bucket |
| `durable_objects` | `{name, class_name}[]` | `[]` | `name` is the binding, `class_name` a class exported by this worker. Always SQLite-backed |
| `services` | `{binding, worker, entrypoint?}[]` | `[]` | `worker` is another worker's `name`. `entrypoint` selects a named `WorkerEntrypoint` export; omit for the default export |
| `assets` | string or object | none | Directory of static files, absolute path under `/data`. Bound as `env.ASSETS`. Object form: `{"directory", "not_found_handling": "none"\|"404-page"\|"single-page-application", "html_handling": "auto-trailing-slash"\|"drop-trailing-slash"\|"force-trailing-slash"\|"none", "run_worker_first": bool\|string[]}` |
| `crons` | string[] | `[]` | 5-field cron expressions, UTC |
| `classic_weekdays` | boolean | `false` | Number the days of the week 0-7 from Sunday, see [Cron](#cron) |

Binding names must match `^[A-Za-z_$][A-Za-z0-9_$]*$` and be unique within a
worker across all binding kinds (`ASSETS` is taken when `assets` is set).

Validation has two levels, and they fail differently:

- **Manifest level** (not JSON, not an object, bad port, `workers` not an array,
  a worker without a valid `name`, duplicate names): the whole reload is
  rejected with HTTP 400 and nothing changes.
- **Worker level** (anything else in one worker's entry, a build error, a
  startup error): only that worker goes to `error`; the others are applied.

## Data plane (port 8787)

nginx must send, per request:

| Header | Required | Meaning |
| --- | --- | --- |
| `X-Dpplus-Worker: <name>` | yes | Which worker handles the request |
| `Host` | yes | The original host; becomes the host of `request.url` |
| `X-Forwarded-Proto` | recommended | `https` or `http` (anything else is treated as `http`); becomes the scheme of `request.url` |
| `X-Real-IP` | recommended | Client address; becomes `CF-Connecting-IP`. Without it the TCP peer address is used |

What the worker sees:

- `request.url` = `<X-Forwarded-Proto>://<Host><path and query>`, method and body unchanged.
- `CF-Connecting-IP` (from `X-Real-IP`), `CF-Visitor: {"scheme":"..."}`, `X-Forwarded-Proto` (normalised).
- Every other client header unchanged, including `X-Real-IP` and `X-Forwarded-For`.
- Never: `X-Dpplus-*` and `MF-*` headers (stripped; `MF-*` are Miniflare's internal
  control headers and are not accepted from outside), nor a client-supplied `CF-Connecting-IP`.
- `request.cf` is `{"colo":"DPPLUS","httpProtocol":"HTTP/1.1",...}`: there is no geo data.

Recommended nginx location:

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Dpplus-Worker hello;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;   # map $http_upgrade $connection_upgrade { default upgrade; '' close; }
    proxy_buffering off;            # streaming responses
    proxy_request_buffering off;    # streaming uploads
    proxy_read_timeout 3600s;       # WebSockets
    client_max_body_size 100m;      # the runtime itself has no body limit
}
```

Bodies are streamed in both directions, chunked requests included. WebSocket
upgrades are supported (the proxy pipes the upgraded socket). The runtime sets
no request timeouts of its own; nginx owns them.

Responses generated by the runtime itself (not by a worker) are JSON and always
carry an `X-Dpplus-Error` header:

| Status | `X-Dpplus-Error` / `error` | When |
| --- | --- | --- |
| 404 | `missing_worker_header` | No `X-Dpplus-Worker` header |
| 404 | `unknown_worker` | Name not in the loaded manifest |
| 503 | `starting` | The first manifest load has not finished yet (`Retry-After: 1`) |
| 503 | `worker_disabled` | `enabled: false` |
| 503 | `worker_unavailable` | Worker is in `error` and no earlier version is serving |
| 502 | `bad_gateway` | The worker's `workerd` did not answer (for example during a crash restart) |
| 500 | `worker-exception` | The worker's `fetch` threw. Body is `Internal Server Error`; the stack goes to the worker's log, not to the client |

Example: `{"error":"unknown_worker","worker":"nope"}`.

While a worker is being swapped by a reload, requests for it are held (up to
15 s) and then served by the new version, so a normal deploy produces no failed
requests, only a short delay. Open WebSockets and unfinished streams of the
swapped worker are cut after a 5 s drain.

`/cdn-cgi/*` paths are reserved by Miniflare and answer 403 for public hosts.

## Control plane (port 8788)

JSON in, JSON out. With `DPPLUS_CONTROL_TOKEN` set, send
`Authorization: Bearer <token>`; otherwise `401 {"ok":false,"error":"unauthorized"}`.

### `GET /healthz`

`200 {"ok":true}` as soon as the control port is up. Never needs the token.

### `GET /status`

```json
{
  "runtime": { "name": "dpplus-workers-runtime", "version": "0.2.0", "node": "v22.24.0",
               "miniflare": "5.20261217.1", "workerd": "1.20261217.1", "wrangler": "4.177.0",
               "esbuild": "0.28.2", "started_at": "2026-12-25T03:46:33.721Z", "uptime_s": 117, "pid": 1 },
  "manifest": { "path": "/data/manifest.json", "loaded_at": "2026-12-25T03:46:34.771Z",
                "error": null, "port": 8787, "control_port": 8788 },
  "workers": [
    { "name": "counter", "state": "running", "error": null, "serving": true,
      "crons": ["* * * * *"], "built_at": "2026-12-25T03:46:33.814Z",
      "started_at": "2026-12-25T03:46:34.388Z", "bundle_hash": "1feee048291f",
      "runtime_restarts": 0,
      "last_scheduled": { "cron": "* * * * *", "at": "2026-12-25T03:48:00.000Z", "source": "cron",
                          "outcome": "ok", "duration_ms": 239, "error": null } },
    { "name": "broken", "state": "error", "serving": false,
      "error": "bundle failed: index.js:4:2: Expected \")\" but found \"}\"",
      "crons": [], "built_at": null, "started_at": null, "bundle_hash": null,
      "runtime_restarts": 0, "last_scheduled": null }
  ]
}
```

- `state`: `running` (the manifest's current version is serving), `error`
  (the current version failed to validate, build or start; `error` has the text),
  `disabled`.
- `serving`: whether some version of the worker answers requests. `error` +
  `serving: true` means the new version failed and the **previous good version
  is still serving** (this only happens on reload, never after a container restart).
- `built_at` / `started_at` / `bundle_hash` describe the version that is serving.
  `built_at` is when this process first built that bundle; it is not persisted
  across container restarts.
- `manifest.error` holds the last manifest-level rejection, `null` after a good load.
- `runtime_restarts` counts automatic `workerd` restarts after a crash.

### `POST /reload`

Re-reads `/data/manifest.json` and re-bundles every worker (bundling is cheap),
then restarts only workers whose manifest entry, bundle output or assets
directory listing (path, size, mtime) changed. Optional body
`{"force": ["name", ...]}` restarts the named workers even if unchanged
(`["*"]` for all). Reloads are serialised.

```json
{ "ok": true, "warnings": [],
  "results": [
    { "name": "broken2", "action": "removed",   "state": null,      "error": null, "serving": false },
    { "name": "hello",   "action": "updated",   "state": "running", "error": null, "serving": true },
    { "name": "counter", "action": "unchanged", "state": "running", "error": null, "serving": true },
    { "name": "broken",  "action": "failed",    "state": "error",   "serving": false,
      "error": "bundle failed: index.js:4:2: Expected \")\" but found \"}\"" },
    { "name": "late",    "action": "added",     "state": "running", "error": null, "serving": true }
  ] }
```

`action` is one of `added`, `updated`, `unchanged`, `started` (was disabled or
failed before, now running), `disabled`, `removed`, `failed`. HTTP 200 with
`ok: true` means the manifest was applied; check each result's `state` for
per-worker failures. `warnings` lists non-fatal notes (port change ignored,
service binding target not in the manifest).

A failed update never takes a working worker down:

- build fails: the old instance is never stopped;
- the new version fails to start: the old version is started again (rollback).

In both cases the result is `{"action":"failed","state":"error","serving":true}`.

Manifest-level failure: `400 {"ok":false,"error":"duplicate worker name \"hello\"","kept_previous":true}`;
nothing was changed.

### `POST /scheduled`

Body `{"worker": "hello", "cron": "*/5 * * * *"}`. Calls the worker's
`scheduled` handler now with that `cron` string (it does not have to be one of
the configured crons; `""` is allowed) and waits for it.

- `200 {"ok":true,"worker":"hello","cron":"*/5 * * * *","outcome":"ok","duration_ms":215,"error":null}`
- handler threw: `200 {"ok":false,...,"outcome":"exception",...}` (stack is in the worker log)
- `404 {"ok":false,"error":"unknown_worker","worker":"nope"}`
- `409 {"ok":false,"error":"worker_not_running","worker":"broken","state":"error"}`
- `400` for a malformed body or cron string

### `GET /logs?worker=<name>&tail=200`

Newest last. `tail` is capped at `DPPLUS_LOG_BUFFER_LINES`. Without `worker`
(or with `worker=_runtime`) it returns the supervisor's lifecycle events.
`404` for an unknown worker.

```json
{ "worker": "hello", "lines": [
  { "ts": "2026-12-25T03:36:11.128Z", "level": "error", "source": "worker",
    "msg": "[dpplus] uncaught exception in fetch: Error: boom from hello\n    at Object.fetch (file:///data/build/hello/worker.mjs:31:42)" },
  { "ts": "2026-12-25T03:36:11.151Z", "level": "log",  "source": "worker",  "msg": "hello log line ?a=1" },
  { "ts": "2026-12-25T03:37:15.437Z", "level": "info", "source": "runtime", "msg": "scheduled \"*/5 * * * *\" (manual) -> ok in 426 ms" }
] }
```

`source` is `worker` (the worker's `console.*`, level = the console method, and
uncaught exceptions with the `[dpplus] uncaught exception in fetch|scheduled:`
prefix) or `runtime` (build and start errors, start/stop notices, cron results,
`workerd` crash notices). Lines longer than 8 KiB are truncated. The same
entries are appended to `/data/logs/<name>.log` as JSON lines; at
`DPPLUS_LOG_MAX_BYTES` the file is renamed to `<name>.log.1` (replacing the
previous one), so a worker uses at most twice the cap on disk. The in-memory
buffer starts empty after a container restart; the files remain.

## Behaviour details

### Bundling (`bundle: true`)

esbuild with: ESM output, `platform: browser`, `target: es2022`, conditions
`workerd`, `worker`, `browser`, main fields `browser`, `module`, `main`,
`cloudflare:*` and `node:*` external, `process.env.NODE_ENV` = `"production"`.
TypeScript/TSX and multi-file imports work; npm packages are resolved from
`node_modules` directories next to (or above) the entry, so the panel must
upload them (the runtime never runs `npm install`). Extras that match wrangler's
defaults: `.txt`, `.html`, `.sql` import as strings, `.bin` as bytes, `.wasm`
(and `.wasm?module`) as a `WebAssembly.Module`. With a `nodejs_compat*` flag,
bare Node built-in imports (`import "crypto"`) are rewritten to `node:` ones.

Every worker's real main module is a small generated wrapper
(`__dpplus_entry.mjs`) that re-exports the user's module and wraps the default
export's `fetch` and `scheduled` to log uncaught exceptions. It works for both
object-style (`export default { fetch }`) and class-style
(`export default class extends WorkerEntrypoint`) workers; named exports
(Durable Object classes, named entrypoints) pass through untouched.

### Cron

5 fields (`minute hour day-of-month month day-of-week`), evaluated in UTC at
each minute boundary, with the meaning they have on Cloudflare: `*`, lists,
ranges, steps, month names `JAN-DEC`, day names `SUN-SAT`, day-of-week `1-7`
where **1 is Sunday and 7 is Saturday**, `L`, `LW` and `15W` in the day of the
month, `6L` (last Friday) and `6#2` (second Friday) in the day of the week. When
both day fields are restricted, either may match. A worker with
`"classic_weekdays": true` counts `0-7` with Sunday as 0 and 7 instead, as this
runtime did before 0.2.0. An expression that is not understood puts that worker
in `error`. The
handler receives `controller.cron` and `controller.scheduledTime` (the minute
boundary). A failing handler is logged and reported in `last_scheduled`; it
never affects the service. Missed minutes (container down) are not replayed.

### Crashes

If a worker's `workerd` process dies, Miniflare restarts it automatically; the
supervisor logs `worker_runtime_restarted` and counts it in `runtime_restarts`.
Requests to that worker may get `502` for a fraction of a second; other workers
are not affected. In-memory Durable Object state is lost, persisted state is not.

### Shutdown

On SIGTERM: stop accepting connections, wait up to 2.5 s for in-flight
requests, dispose every instance (up to 5 s), exit 0.

## Measured numbers

Measured in an isolated Docker-in-Docker lab on an x86-64 Linux host, image
`dpplus/workers-runtime:0.2.0`, container limited to 2 CPUs and 1 GiB:

| What | Result |
| --- | --- |
| Idle memory, 3 workers (`docker stats`) | about 203 MiB (supervisor about 100 MB PSS, each `workerd` 43-62 MB PSS) |
| Idle memory, 6 running workers | about 318-373 MiB |
| Cold start (`docker start` to control port answering) | 0.7-1.5 s on a quiet host, up to 3.9 s on a busy one |
| Cold start (`docker start` to all 7 test workers ready) | 1.4-3.0 s on a quiet host, up to 9.2 s on a busy one |
| Reload with one changed and one added worker | 0.3-0.75 s |
| Image size (`docker images`) | 685 MB unpacked, 167 MB compressed |

## Known gaps

- **Not Cloudflare's edge.** No geo data in `request.cf`, no CDN cache in front,
  no per-request CPU or memory limits, no subrequest limits. A runaway worker is
  only bounded by the container's limits (it does have its own process).
- **Bindings**: text/JSON vars, KV, D1, R2, SQLite Durable Objects, service
  bindings, static assets. Not wired: Queues, Workflows, Hyperdrive, Vectorize,
  AI, Analytics Engine, Browser Rendering, email, rate limiting, secrets store,
  dispatch namespaces, tail workers, KV-backed (non-SQLite) Durable Objects,
  Durable Object classes that live in another worker.
- KV/D1/R2 state is private to each worker; two workers cannot share a
  namespace, database or bucket (use a service binding).
- No D1/KV/R2 import, export or migration tooling. D1 schema changes are the
  worker's (or the panel's) job.
- `bundle: false` supports a single ES module file only. Service-worker syntax
  (`addEventListener("fetch")`) is not supported. No source maps: stack traces
  point into the bundled `worker.mjs`.
- With `nodejs_compat` only the Node APIs `workerd` implements natively are
  available; wrangler's extra polyfills (unenv) are not applied.
- Cron: no catch-up of missed runs.
- `/cdn-cgi/*` is not routed to workers.
- Ports are read at boot only.
- The control API has no TLS and only an optional bearer token; keep it on loopback.
- Miniflare's dev registry (service bindings) and automatic crash restart are
  upstream features marked as development tooling; they behaved correctly in the
  tests run for this component, but they are not an edge-grade guarantee.

## `cf-deploy.mjs`

Deploys to real Cloudflare with the pinned wrangler. Run it inside the image:

```sh
docker run --rm -e CLOUDFLARE_API_TOKEN -e CLOUDFLARE_ACCOUNT_ID \
  -v /var/lib/dockpanel/plus/workers:/data:ro \
  dpplus/workers-runtime:0.2.0 node /app/cf-deploy.mjs worker /data/deploy/hello.json
```

- `node cf-deploy.mjs worker <spec.json> [--dry-run]`
- `node cf-deploy.mjs pages <spec.json>`

Worker spec:

```json
{ "name": "hello", "dir": "/data/workers/hello/current", "main": "index.js",
  "compatibility_date": "2026-01-01", "compatibility_flags": ["nodejs_compat"],
  "vars": { "KEY": "value" },
  "kv": [{ "binding": "MY_KV", "id": "<namespace id>" }],
  "d1": [{ "binding": "DB", "database_name": "mydb", "database_id": "<uuid>" }],
  "r2": [{ "binding": "BUCKET", "bucket_name": "my-bucket" }],
  "routes": [{ "pattern": "app.example.com/*", "zone_name": "example.com" },
             { "pattern": "api.example.com", "custom_domain": true }],
  "workers_dev": false }
```

Required: `name`, `dir`, `main` (relative to `dir`), `compatibility_date`. Each
route needs `zone_name` or `custom_domain: true`. `workers_dev` defaults to
`true`. Optional extras mirroring the runtime manifest: `durable_objects`
(`[{name, class_name}]`, generates a `v1` `new_sqlite_classes` migration unless
`migrations` is given), `services` (`[{binding, worker, entrypoint?}]`),
`crons`, `assets` (directory relative to `dir`, bound as `ASSETS`).

Pages spec: `{ "project": "my-site", "dir": "/data/sites/my-site", "branch": "main", "create_if_missing": true }`.
`branch` defaults to `main`. With `create_if_missing` the helper first runs
`wrangler pages project create` and treats "already exists" as success.

Behaviour:

- Credentials come only from `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
  They are passed to wrangler through its environment, never written to disk,
  and the token is masked if it ever shows up in wrangler's output.
- The wrangler config is generated in a fresh temp directory (also used as
  wrangler's `HOME`, so a stored login is never picked up) that is removed
  afterwards. The worker's own `wrangler.toml`, if any, is ignored.
- wrangler's output is streamed to **stderr**. **stdout** carries exactly one
  line: `{"ok":true,"url":"https://...","detail":"..."}` or `{"ok":false,"error":"..."}`.
  `url` is the `workers.dev` / `pages.dev` URL wrangler printed, else the first
  route, else `""`.
- Exit codes: `0` deployed, `1` wrangler failed (the `error` holds wrangler's
  `[ERROR]` text), `2` bad usage, spec or missing credentials.
- `--dry-run` (worker only) runs `wrangler deploy --dry-run`: it validates the
  generated config and bundles the worker without credentials or network.
- `DPPLUS_DEPLOY_TIMEOUT_MS` (default 600000) bounds each wrangler invocation.

Only the failure paths and `--dry-run` have been exercised (no Cloudflare
account was available): a successful deploy, URL extraction from wrangler's
success output, and the Pages path beyond the first API call are untested.
