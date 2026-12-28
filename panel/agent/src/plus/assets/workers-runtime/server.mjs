#!/usr/bin/env node
// DockPanel Plus - self-hosted Cloudflare-Workers-compatible runtime.
//
// One Node process supervises one Miniflare (workerd) instance per worker:
//   - data plane   :8787  dispatches by the `X-Dpplus-Worker` header
//   - control plane :8788  /status /reload /scheduled /logs /healthz
// The full contract (manifest schema, headers, API, limits) is in README.md.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Miniflare, Log, LogLevel } from 'miniflare';
import * as esbuild from 'esbuild';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DPPLUS_DATA_DIR || '/data');
const MANIFEST_PATH = path.join(DATA_DIR, 'manifest.json');
const BUILD_DIR = path.join(DATA_DIR, 'build');
const STATE_DIR = path.join(DATA_DIR, 'state');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const BIND_HOST = process.env.DPPLUS_BIND || '0.0.0.0';
const CONTROL_TOKEN = process.env.DPPLUS_CONTROL_TOKEN || '';
const LOG_MAX_BYTES = intEnv('DPPLUS_LOG_MAX_BYTES', 5 * 1024 * 1024);
const LOG_BUFFER_LINES = intEnv('DPPLUS_LOG_BUFFER_LINES', 1000);
const LOG_LINE_MAX = 8192;
const START_TIMEOUT_MS = intEnv('DPPLUS_START_TIMEOUT_MS', 30000);
const BUILD_TIMEOUT_MS = intEnv('DPPLUS_BUILD_TIMEOUT_MS', 60000);
const HOLD_TIMEOUT_MS = 15000; // how long a request waits for a worker that is being swapped
const DRAIN_TIMEOUT_MS = 5000; // how long a swap waits for in-flight requests
const START_CONCURRENCY = 4;
const REGISTRY_DIR = path.join(os.tmpdir(), 'dpplus-registry');
const TMP_DIR = path.join(os.tmpdir(), 'dpplus-tmp');
const RUNTIME_LOG = '_runtime';

const DEFAULT_PORT = 8787;
const DEFAULT_CONTROL_PORT = 8788;
const DEFAULT_COMPAT_DATE = '2026-01-01';

const EXIT_OK = 0;
const EXIT_FATAL = 1; // unexpected failure during boot
const EXIT_DATA_DIR = 2; // /data missing or not writable
const EXIT_LISTEN = 3; // could not bind a port

function intEnv(name, dflt) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

function pkgVersion(name) {
  try {
    const p = name === '.' ? path.join(APP_DIR, 'package.json') : path.join(APP_DIR, 'node_modules', name, 'package.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

const VERSIONS = {
  // Not taken from package.json: changing that file would make every upgrade
  // of the image install all of its dependencies again.
  runtime: '0.2.0',
  node: process.version,
  miniflare: pkgVersion('miniflare'),
  workerd: pkgVersion('workerd'),
  wrangler: pkgVersion('wrangler'),
  esbuild: pkgVersion('esbuild'),
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const stripAnsi = (s) => String(s).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

// One JSON line per lifecycle event on stdout; mirrored into the `_runtime`
// log buffer (GET /logs without a worker) once the logs directory is usable.
let runtimeLogReady = false;
function emit(event, fields = {}) {
  try {
    process.stdout.write(JSON.stringify({ ts: nowIso(), event, ...fields }) + '\n');
  } catch {
    // stdout gone: nothing useful to do
  }
  if (runtimeLogReady && event !== 'log_file_error') {
    try {
      const level = /error|fatal|rejected|failed|exception|rejection/.test(event) ? 'error' : 'info';
      logFor(RUNTIME_LOG).push(level, `${event} ${JSON.stringify(fields)}`, 'runtime');
    } catch {
      // never let logging break the caller
    }
  }
}

function errText(e) {
  if (!e) return 'unknown error';
  if (typeof e === 'string') return e;
  return stripAnsi(e.message || String(e));
}

function withTimeout(promise, ms, what) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const run = async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

class Mutex {
  #tail = Promise.resolve();
  run(fn) {
    const p = this.#tail.then(fn, fn);
    this.#tail = p.catch(() => {});
    return p;
  }
}

// ---------------------------------------------------------------------------
// Per-worker logs: bounded ring buffer + size-capped file
// ---------------------------------------------------------------------------

class LogBuffer {
  constructor(name) {
    this.name = name;
    this.lines = [];
    this.file = path.join(LOGS_DIR, `${name}.log`);
    this.size = 0;
    this.fd = null;
    this.broken = false;
  }

  #open() {
    if (this.fd !== null || this.broken) return;
    try {
      this.fd = fs.openSync(this.file, 'a');
      this.size = fs.fstatSync(this.fd).size;
    } catch (e) {
      this.broken = true;
      emit('log_file_error', { worker: this.name, error: errText(e) });
    }
  }

  push(level, msg, source = 'worker') {
    let text = stripAnsi(msg);
    if (text.length > LOG_LINE_MAX) text = text.slice(0, LOG_LINE_MAX) + '...[truncated]';
    const entry = { ts: nowIso(), level, source, msg: text };
    this.lines.push(entry);
    if (this.lines.length > LOG_BUFFER_LINES) this.lines.splice(0, this.lines.length - LOG_BUFFER_LINES);
    this.#open();
    if (this.fd === null) return;
    const line = JSON.stringify(entry) + '\n';
    try {
      if (this.size + line.length > LOG_MAX_BYTES && this.size > 0) {
        fs.closeSync(this.fd);
        this.fd = null;
        fs.renameSync(this.file, this.file + '.1'); // keeps exactly one previous file
        this.#open();
        if (this.fd === null) return;
      }
      fs.writeSync(this.fd, line);
      this.size += Buffer.byteLength(line);
    } catch (e) {
      this.broken = true;
      emit('log_file_error', { worker: this.name, error: errText(e) });
    }
  }

  tail(n) {
    return this.lines.slice(-n);
  }

  close() {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }
  }
}

const logBuffers = new Map();
function logFor(name) {
  let b = logBuffers.get(name);
  if (!b) {
    b = new LogBuffer(name);
    logBuffers.set(name, b);
  }
  return b;
}

// Miniflare's own messages (runtime warnings, crash/restart notices).
class WorkerLog extends Log {
  constructor(name) {
    super(LogLevel.WARN);
    this.workerName = name;
  }
  log(message) {
    logFor(this.workerName).push('info', message, 'runtime');
  }
  logWithLevel(level, message) {
    if (level > LogLevel.WARN) return;
    logFor(this.workerName).push(level === LogLevel.ERROR ? 'error' : 'warn', message, 'runtime');
  }
  error(e) {
    logFor(this.workerName).push('error', (e && (e.stack || e.message)) || String(e), 'runtime');
  }
}

// ---------------------------------------------------------------------------
// Cron (5-field, UTC, days of the week as Cloudflare numbers them)
// ---------------------------------------------------------------------------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseCronField(src, min, max, names, base) {
  const out = new Set();
  const num = (tok) => {
    const t = tok.toLowerCase();
    if (names && names.includes(t)) return names.indexOf(t) + base;
    if (!/^\d+$/.test(t)) throw new Error(`bad value "${tok}"`);
    return Number(t);
  };
  for (const part of src.split(',')) {
    if (part === '') throw new Error('empty list item');
    const [range, stepRaw, extra] = part.split('/');
    if (extra !== undefined) throw new Error(`bad step in "${part}"`);
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1) throw new Error(`bad step in "${part}"`);
      step = Number(stepRaw);
    }
    let lo;
    let hi;
    if (range === '*') {
      lo = min;
      hi = max;
    } else if (range.includes('-')) {
      const [a, b, c] = range.split('-');
      if (c !== undefined) throw new Error(`bad range "${range}"`);
      lo = num(a);
      hi = num(b);
    } else {
      lo = num(range);
      hi = stepRaw !== undefined ? max : lo;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`"${part}" is outside ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

const lastOfMonth = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();

// `15W`: the weekday nearest to the 15th, never leaving the month.
function nearestWeekday(d, n) {
  const last = lastOfMonth(d);
  if (n > last) return 0;
  const wd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), n)).getUTCDay();
  if (wd === 6) return n === 1 ? 3 : n - 1;
  if (wd === 0) return n === last ? n - 2 : n + 1;
  return n;
}

// Splits a day field into plain items and tests for the `L`, `W` and `#` ones.
function specials(src, make) {
  const plain = [];
  const tests = [];
  for (const part of src.split(',')) {
    const t = make(part);
    if (t) tests.push(t);
    else plain.push(part);
  }
  return { plain: plain.join(','), tests };
}

function domSpecial(part) {
  if (/^L$/i.test(part)) return (d) => d.getUTCDate() === lastOfMonth(d);
  if (/^(LW|WL)$/i.test(part)) return (d) => d.getUTCDate() === nearestWeekday(d, lastOfMonth(d));
  const m = /^(\d+)W$/i.exec(part);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 1 || n > 31) throw new Error(`"${part}" is outside 1-31`);
  return (d) => d.getUTCDate() === nearestWeekday(d, n);
}

// `classic` is the numbering this runtime used at first and which existing
// workers keep: 0-7, Sunday is 0 and 7. Cloudflare's is 1-7, Sunday is 1.
function weekdays(src, classic) {
  const set = classic ? parseCronField(src, 0, 7, DAYS, 0) : parseCronField(src, 1, 7, DAYS, 1);
  return new Set([...set].map((v) => (classic ? v % 7 : v - 1)));
}

function dowSpecial(part, classic) {
  const m = /^([a-z]{3}|\d)(?:(L)|#([1-5]))$/i.exec(part);
  if (!m) return null;
  const [wd] = weekdays(m[1], classic);
  if (m[2]) return (d) => d.getUTCDay() === wd && d.getUTCDate() + 7 > lastOfMonth(d);
  return (d) => d.getUTCDay() === wd && Math.ceil(d.getUTCDate() / 7) === Number(m[3]);
}

function parseCron(expr, classic = false) {
  if (typeof expr !== 'string') throw new Error('cron must be a string');
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron "${expr}" must have exactly 5 fields`);
  try {
    const dom = specials(f[2], domSpecial);
    const dow = specials(f[4], (p) => dowSpecial(p, classic));
    return {
      expr: expr.trim(),
      minute: parseCronField(f[0], 0, 59),
      hour: parseCronField(f[1], 0, 23),
      dom: dom.plain || !dom.tests.length ? parseCronField(dom.plain, 1, 31) : new Set(),
      domTests: dom.tests,
      month: parseCronField(f[3], 1, 12, MONTHS, 1),
      dow: dow.plain || !dow.tests.length ? weekdays(dow.plain, classic) : new Set(),
      dowTests: dow.tests,
      domAny: f[2] === '*',
      dowAny: f[4] === '*',
    };
  } catch (e) {
    throw new Error(`cron "${expr}": ${e.message}`);
  }
}

function cronMatches(c, d) {
  if (!c.minute.has(d.getUTCMinutes()) || !c.hour.has(d.getUTCHours()) || !c.month.has(d.getUTCMonth() + 1)) return false;
  const dom = c.dom.has(d.getUTCDate()) || c.domTests.some((t) => t(d));
  const dow = c.dow.has(d.getUTCDay()) || c.dowTests.some((t) => t(d));
  if (c.domAny || c.dowAny) return dom && dow;
  return dom || dow; // both restricted: classic cron ORs them
}

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

class ManifestError extends Error {}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const BINDING_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function insideData(p) {
  const r = path.resolve(p);
  return r === DATA_DIR || r.startsWith(DATA_DIR + path.sep);
}

function parseManifestText(text) {
  let m;
  try {
    m = JSON.parse(text);
  } catch (e) {
    throw new ManifestError(`manifest is not valid JSON: ${e.message}`);
  }
  if (m === null || typeof m !== 'object' || Array.isArray(m)) throw new ManifestError('manifest must be a JSON object');
  const port = m.port ?? DEFAULT_PORT;
  const controlPort = m.control_port ?? DEFAULT_CONTROL_PORT;
  for (const [k, v] of [['port', port], ['control_port', controlPort]]) {
    if (!Number.isInteger(v) || v < 1 || v > 65535) throw new ManifestError(`"${k}" must be an integer 1-65535`);
  }
  if (port === controlPort) throw new ManifestError('"port" and "control_port" must differ');
  const workers = m.workers ?? [];
  if (!Array.isArray(workers)) throw new ManifestError('"workers" must be an array');
  const seen = new Set();
  workers.forEach((w, i) => {
    if (w === null || typeof w !== 'object' || Array.isArray(w)) throw new ManifestError(`workers[${i}] must be an object`);
    if (typeof w.name !== 'string' || !NAME_RE.test(w.name)) {
      throw new ManifestError(`workers[${i}].name must match ${NAME_RE} (got ${JSON.stringify(w.name)})`);
    }
    if (seen.has(w.name)) throw new ManifestError(`duplicate worker name "${w.name}"`);
    seen.add(w.name);
  });
  return { port, controlPort, workers };
}

// Per-worker validation. Throws a plain Error: only that worker goes to `error`.
function normalizeWorker(raw) {
  const fail = (msg) => {
    throw new Error(`manifest: ${msg}`);
  };
  const strList = (key) => {
    const v = raw[key] ?? [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) fail(`"${key}" must be an array of strings`);
    return v;
  };
  const used = new Set();
  const binding = (b, where) => {
    if (typeof b !== 'string' || !BINDING_RE.test(b)) fail(`${where}: invalid binding name ${JSON.stringify(b)}`);
    if (used.has(b)) fail(`binding name "${b}" is used twice`);
    used.add(b);
    return b;
  };

  const enabled = raw.enabled ?? true;
  if (typeof enabled !== 'boolean') fail('"enabled" must be a boolean');

  let assets = null;
  if (raw.assets !== undefined && raw.assets !== null) {
    const a = typeof raw.assets === 'string' ? { directory: raw.assets } : raw.assets;
    if (typeof a !== 'object' || Array.isArray(a) || typeof a.directory !== 'string') {
      fail('"assets" must be a directory path or an object with "directory"');
    }
    if (!path.isAbsolute(a.directory) || !insideData(a.directory)) fail(`"assets" directory must be an absolute path under ${DATA_DIR}`);
    const nf = a.not_found_handling;
    if (nf !== undefined && !['none', '404-page', 'single-page-application'].includes(nf)) fail('assets.not_found_handling is invalid');
    const hh = a.html_handling;
    if (hh !== undefined && !['auto-trailing-slash', 'drop-trailing-slash', 'force-trailing-slash', 'none'].includes(hh)) {
      fail('assets.html_handling is invalid');
    }
    const rwf = a.run_worker_first;
    if (rwf !== undefined && typeof rwf !== 'boolean' && !(Array.isArray(rwf) && rwf.every((x) => typeof x === 'string'))) {
      fail('assets.run_worker_first must be a boolean or an array of strings');
    }
    assets = {
      directory: path.resolve(a.directory),
      not_found_handling: nf ?? null,
      html_handling: hh ?? null,
      run_worker_first: rwf ?? null,
    };
    binding('ASSETS', 'assets');
  }

  let entry = null;
  if (raw.entry !== undefined && raw.entry !== null) {
    if (typeof raw.entry !== 'string' || !path.isAbsolute(raw.entry) || !insideData(raw.entry)) {
      fail(`"entry" must be an absolute path under ${DATA_DIR}`);
    }
    entry = path.resolve(raw.entry);
  } else if (!assets) {
    fail('"entry" is required (it may only be omitted for an assets-only worker)');
  }

  const bundle = raw.bundle ?? true;
  if (typeof bundle !== 'boolean') fail('"bundle" must be a boolean');

  const compatDate = raw.compatibility_date ?? DEFAULT_COMPAT_DATE;
  if (typeof compatDate !== 'string' || !DATE_RE.test(compatDate)) fail('"compatibility_date" must look like YYYY-MM-DD');
  const compatFlags = strList('compatibility_flags');

  const vars = raw.vars ?? {};
  if (vars === null || typeof vars !== 'object' || Array.isArray(vars)) fail('"vars" must be an object');
  for (const k of Object.keys(vars)) binding(k, 'vars');

  const kv = strList('kv').map((b) => binding(b, 'kv'));
  const d1 = strList('d1').map((b) => binding(b, 'd1'));
  const r2 = strList('r2').map((b) => binding(b, 'r2'));

  const dos = raw.durable_objects ?? [];
  if (!Array.isArray(dos)) fail('"durable_objects" must be an array');
  const durableObjects = dos.map((d, i) => {
    if (!d || typeof d !== 'object') fail(`durable_objects[${i}] must be an object`);
    if (typeof d.class_name !== 'string' || !BINDING_RE.test(d.class_name)) fail(`durable_objects[${i}].class_name is invalid`);
    return { name: binding(d.name, `durable_objects[${i}]`), class_name: d.class_name };
  });

  const svcs = raw.services ?? [];
  if (!Array.isArray(svcs)) fail('"services" must be an array');
  const services = svcs.map((s, i) => {
    if (!s || typeof s !== 'object') fail(`services[${i}] must be an object`);
    if (typeof s.worker !== 'string' || !NAME_RE.test(s.worker)) fail(`services[${i}].worker is not a valid worker name`);
    if (s.entrypoint !== undefined && s.entrypoint !== null && (typeof s.entrypoint !== 'string' || !BINDING_RE.test(s.entrypoint))) {
      fail(`services[${i}].entrypoint is invalid`);
    }
    return { binding: binding(s.binding, `services[${i}]`), worker: s.worker, entrypoint: s.entrypoint ?? null };
  });

  const classic = raw.classic_weekdays ?? false;
  if (typeof classic !== 'boolean') fail('"classic_weekdays" must be a boolean');
  const crons = strList('crons').map((c) => parseCron(c, classic));

  return {
    name: raw.name,
    enabled,
    entry,
    bundle,
    compatibility_date: compatDate,
    compatibility_flags: compatFlags,
    vars,
    kv,
    d1,
    r2,
    durable_objects: durableObjects,
    services,
    assets,
    crons,
    classic_weekdays: classic,
  };
}

// ---------------------------------------------------------------------------
// Build (esbuild) and the exception-logging wrapper
// ---------------------------------------------------------------------------

const WRAPPER_MODULE = '__dpplus_entry.mjs';
const USER_MODULE = 'worker.mjs';

// The wrapper is the worker's real main module. It re-exports everything from
// the user's module (Durable Object classes, named entrypoints) and wraps the
// default export's fetch/scheduled so uncaught exceptions land in the worker's
// log and the client gets a plain 500 instead of a stack trace.
const WRAPPER_SOURCE = `import * as __m from "./${USER_MODULE}";
export * from "./${USER_MODULE}";
const __d = __m.default;
const __report = (kind, e) => {
  try { console.error("[dpplus] uncaught exception in " + kind + ": " + ((e && (e.stack || e.message)) || String(e))); } catch {}
};
const __fail = () => new Response("Internal Server Error\\n", { status: 500, headers: { "content-type": "text/plain; charset=utf-8", "x-dpplus-error": "worker-exception" } });
const __wrapFetch = (fn) => async function (...a) {
  try { return await fn.apply(this, a); } catch (e) { __report("fetch", e); return __fail(); }
};
const __wrapOther = (kind, fn) => async function (...a) {
  try { return await fn.apply(this, a); } catch (e) { __report(kind, e); throw e; }
};
let __w = __d;
try {
  if (typeof __d === "function" && __d.prototype) {
    const W = class extends __d {};
    if (typeof __d.prototype.fetch === "function") W.prototype.fetch = __wrapFetch(__d.prototype.fetch);
    if (typeof __d.prototype.scheduled === "function") W.prototype.scheduled = __wrapOther("scheduled", __d.prototype.scheduled);
    __w = W;
  } else if (__d && typeof __d === "object") {
    const o = { ...__d };
    if (typeof __d.fetch === "function") o.fetch = __wrapFetch(__d.fetch.bind(__d));
    if (typeof __d.scheduled === "function") o.scheduled = __wrapOther("scheduled", __d.scheduled.bind(__d));
    __w = o;
  }
} catch (e) { __w = __d; }
export default __w ?? {};
`;

const ASSETS_ONLY_SOURCE = `export default { fetch(request, env) { return env.ASSETS.fetch(request); } };\n`;

const NODE_BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith('_')));

function esbuildMessage(e) {
  if (e && Array.isArray(e.errors) && e.errors.length) {
    return e.errors
      .slice(0, 5)
      .map((m) => {
        const loc = m.location ? `${m.location.file}:${m.location.line}:${m.location.column}: ` : '';
        return loc + m.text;
      })
      .join('\n');
  }
  return errText(e);
}

// Returns { modules: {name: {type, contents}}, hash }.
async function buildWorker(spec) {
  const modules = {};
  if (!spec.entry) {
    modules[USER_MODULE] = { type: 'esm', contents: ASSETS_ONLY_SOURCE };
  } else if (!spec.bundle) {
    let src;
    try {
      src = await fsp.readFile(spec.entry, 'utf8');
    } catch (e) {
      throw new Error(`cannot read entry ${spec.entry}: ${e.code || e.message}`);
    }
    modules[USER_MODULE] = { type: 'esm', contents: src };
  } else {
    try {
      await fsp.access(spec.entry, fs.constants.R_OK);
    } catch (e) {
      throw new Error(`cannot read entry ${spec.entry}: ${e.code || e.message}`);
    }
    const nodeCompat = spec.compatibility_flags.some((f) => f.startsWith('nodejs_compat'));
    const wasm = new Map();
    const plugin = {
      name: 'dpplus',
      setup(build) {
        // `import mod from "./x.wasm"` -> separate CompiledWasm module, like wrangler.
        build.onResolve({ filter: /\.wasm(\?module)?$/ }, async (args) => {
          if (args.pluginData?.dpplus) return undefined;
          const spec2 = args.path.replace(/\?module$/, '');
          const r = await build.resolve(spec2, { resolveDir: args.resolveDir, kind: args.kind, pluginData: { dpplus: true } });
          if (r.errors.length) return { errors: r.errors };
          const buf = await fsp.readFile(r.path);
          const name = `wasm/${sha256(buf).slice(0, 16)}-${path.basename(r.path)}`;
          wasm.set(name, new Uint8Array(buf));
          return { path: `./${name}`, external: true };
        });
        if (nodeCompat) {
          // `import "crypto"` -> `node:crypto` (resolved natively by workerd).
          build.onResolve({ filter: /^[a-z_][a-z0-9_/]*$/ }, (args) => {
            if (NODE_BUILTINS.has(args.path)) return { path: `node:${args.path}`, external: true };
            return undefined;
          });
        }
      },
    };
    let result;
    try {
      result = await withTimeout(
        esbuild.build({
          entryPoints: [spec.entry],
          absWorkingDir: path.dirname(spec.entry),
          bundle: true,
          write: false,
          outfile: USER_MODULE,
          format: 'esm',
          platform: 'browser',
          target: 'es2022',
          conditions: ['workerd', 'worker', 'browser'],
          mainFields: ['browser', 'module', 'main'],
          external: ['cloudflare:*', 'node:*'],
          loader: { '.txt': 'text', '.html': 'text', '.sql': 'text', '.bin': 'binary' },
          define: { 'process.env.NODE_ENV': '"production"' },
          legalComments: 'none',
          logLevel: 'silent',
          plugins: [plugin],
        }),
        BUILD_TIMEOUT_MS,
        'bundle',
      );
    } catch (e) {
      throw new Error(`bundle failed: ${esbuildMessage(e)}`);
    }
    modules[USER_MODULE] = { type: 'esm', contents: result.outputFiles[0].text };
    for (const [name, bytes] of wasm) modules[name] = { type: 'wasm', contents: bytes };
  }
  modules[WRAPPER_MODULE] = { type: 'esm', contents: WRAPPER_SOURCE };
  const h = crypto.createHash('sha256');
  for (const name of Object.keys(modules).sort()) {
    h.update(name).update('\0').update(modules[name].contents).update('\0');
  }
  return { modules, hash: h.digest('hex') };
}

async function writeBuildDir(name, built) {
  const dir = path.join(BUILD_DIR, name);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  for (const [modName, mod] of Object.entries(built.modules)) {
    const p = path.join(dir, modName);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, mod.contents);
  }
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ built_at: nowIso(), hash: built.hash, main: WRAPPER_MODULE }, null, 2) + '\n');
}

// Cheap signature of an assets directory (path + size + mtime), so that a
// changed asset restarts the worker on reload (miniflare indexes assets at start).
async function assetsSignature(dir) {
  const h = crypto.createHash('sha256');
  let count = 0;
  const walk = async (d, rel) => {
    let entries;
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch (e) {
      throw new Error(`cannot read assets directory ${dir}: ${e.code || e.message}`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(p, r);
      } else {
        const st = await fsp.stat(p).catch(() => null);
        if (!st) continue;
        if (++count > 50000) throw new Error('assets directory has more than 50000 files');
        h.update(`${r}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
      }
    }
  };
  await walk(dir, '');
  return h.digest('hex');
}

// ---------------------------------------------------------------------------
// Miniflare options for one worker
// ---------------------------------------------------------------------------

function miniflareOptions(spec, modules) {
  const name = spec.name;
  const env = {};
  for (const [k, v] of Object.entries(spec.vars)) env[k] = typeof v === 'string' ? { type: 'text', value: v } : { type: 'json', value: v };
  for (const b of spec.kv) env[b] = { type: 'kv', id: b };
  for (const b of spec.d1) env[b] = { type: 'd1', id: b };
  for (const b of spec.r2) env[b] = { type: 'r2', name: b };
  const exportsCfg = {};
  for (const d of spec.durable_objects) {
    env[d.name] = { type: 'durable-object', worker: name, exportName: d.class_name };
    exportsCfg[d.class_name] = { type: 'durable-object', storage: 'sqlite' };
  }
  for (const s of spec.services) {
    env[s.binding] = s.entrypoint ? { type: 'worker', worker: s.worker, exportName: s.entrypoint } : { type: 'worker', worker: s.worker };
  }
  const config = {
    name,
    compatibilityDate: spec.compatibility_date,
    compatibilityFlags: spec.compatibility_flags,
    manifest: { mainModule: WRAPPER_MODULE, modulesRoot: path.join(BUILD_DIR, name), modules },
    env,
    exports: exportsCfg,
  };
  if (spec.assets) {
    env.ASSETS = { type: 'assets' };
    config.assets = { directory: spec.assets.directory, hasUserWorker: true };
    if (spec.assets.not_found_handling) config.assets.notFoundHandling = spec.assets.not_found_handling;
    if (spec.assets.html_handling) config.assets.htmlHandling = spec.assets.html_handling;
    if (spec.assets.run_worker_first !== null) config.assets.runWorkerFirst = spec.assets.run_worker_first;
  }
  return {
    host: '127.0.0.1',
    port: 0,
    // Static, honest `request.cf`: there is no edge in front of this runtime.
    cf: { colo: 'DPPLUS', httpProtocol: 'HTTP/1.1' },
    logRequests: false,
    log: new WorkerLog(name),
    handleStructuredLogs: (entry) => {
      logFor(name).push(String(entry?.level ?? 'log'), String(entry?.message ?? ''), 'worker');
    },
    resourcePersistencePath: path.join(STATE_DIR, name),
    resourceTmpPath: path.join(TMP_DIR, name),
    // The registry is how service bindings reach workers in other instances.
    enableDevRegistry: true,
    unsafeDevRegistryPath: REGISTRY_DIR,
    telemetry: { enabled: false },
    workers: [{ config, dev: { rootPath: path.join(BUILD_DIR, name) } }],
  };
}

// workerd reports startup failures as JSON lines on stderr: pull the messages out.
function runtimeFailureText(e) {
  const raw = errText(e);
  const msgs = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const j = JSON.parse(t);
      if (j && typeof j.message === 'string') msgs.push(j.message.replace(/^service core:user:[^:]+:\s*/, ''));
    } catch {
      // not JSON
    }
  }
  if (msgs.length) return msgs.join('\n');
  const cause = e && e.cause ? `: ${errText(e.cause)}` : '';
  return raw.split('\nRuntime stderr:')[0] + cause;
}

// ---------------------------------------------------------------------------
// Worker supervisor
// ---------------------------------------------------------------------------

// name -> record
const workers = new Map();
const reloadMutex = new Mutex();
let manifestState = { loaded_at: null, error: null, port: DEFAULT_PORT, control_port: DEFAULT_CONTROL_PORT };
let shuttingDown = false;
let booted = false; // first manifest load finished (or was skipped)

function newRecord(name) {
  return {
    name,
    state: 'error', // running | error | disabled
    error: null,
    spec: null, // spec of the manifest's current entry (may have failed)
    crons: [],
    // what is actually serving (null when nothing is):
    live: null, // { mf, port, sig, spec, options, builtAt, startedAt, bundleHash }
    transition: null, // Promise while the instance is being swapped
    active: 0, // in-flight data-plane requests
    lastScheduled: null,
    restarts: 0,
  };
}

// Miniflare installs its own SIGTERM/SIGINT/SIGHUP listeners that call
// process.exit() straight away, which would cut our graceful shutdown short
// (and turn SIGHUP into an exit). Its "exit" hook, which kills workerd when the
// process ends, is left in place.
const ownSignalHandlers = new Set();
function reclaimSignals() {
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    for (const l of process.listeners(sig)) {
      if (!ownSignalHandlers.has(l)) process.removeListener(sig, l);
    }
  }
}
function onSignal(sig, handler) {
  ownSignalHandlers.add(handler);
  process.on(sig, handler);
}

async function startInstance(rec, options) {
  const mf = new Miniflare({
    ...options,
    unsafeHandleRuntimeRestart: async () => {
      // workerd crashed and miniflare restarted it: the port may have changed.
      try {
        const url = await mf.ready;
        if (rec.live && rec.live.mf === mf) {
          rec.live.port = Number(url.port);
          rec.restarts++;
        }
        logFor(rec.name).push('warn', `workerd restarted after a crash, now on port ${url.port}`, 'runtime');
        emit('worker_runtime_restarted', { worker: rec.name, port: Number(url.port) });
      } catch (e) {
        emit('worker_runtime_restart_failed', { worker: rec.name, error: errText(e) });
      }
    },
  });
  reclaimSignals();
  try {
    const url = await withTimeout(mf.ready, START_TIMEOUT_MS, 'worker start');
    return { mf, port: Number(url.port) };
  } catch (e) {
    await mf.dispose().catch(() => {});
    throw new Error(runtimeFailureText(e));
  }
}

async function stopInstance(rec) {
  const live = rec.live;
  if (!live) return;
  rec.live = null;
  try {
    await withTimeout(live.mf.dispose(), 10000, 'worker stop');
  } catch (e) {
    emit('worker_stop_error', { worker: rec.name, error: errText(e) });
  }
}

async function drain(rec) {
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  while (rec.active > 0 && Date.now() < deadline) await sleep(25);
}

function fail(rec, message, action = 'failed') {
  rec.state = 'error';
  rec.error = message;
  logFor(rec.name).push('error', message, 'runtime');
  emit('worker_error', { worker: rec.name, error: message, serving: !!rec.live });
  return { name: rec.name, action, state: rec.state, error: message, serving: !!rec.live };
}

// Bring one worker in line with its manifest entry. Never throws.
async function reconcile(raw, force) {
  const name = raw.name;
  let rec = workers.get(name);
  const isNew = !rec;
  if (!rec) {
    rec = newRecord(name);
    workers.set(name, rec);
  }
  try {
    let spec;
    try {
      spec = normalizeWorker(raw);
    } catch (e) {
      return fail(rec, errText(e));
    }
    rec.spec = spec;
    rec.crons = spec.crons;

    if (!spec.enabled) {
      const had = !!rec.live;
      if (had) {
        let done;
        rec.transition = new Promise((r) => (done = r));
        try {
          await drain(rec);
          await stopInstance(rec);
        } finally {
          rec.transition = null;
          done();
        }
      }
      rec.state = 'disabled';
      rec.error = null;
      if (had || isNew) emit('worker_disabled', { worker: name });
      return { name, action: had ? 'disabled' : isNew ? 'added' : 'unchanged', state: 'disabled', error: null, serving: false };
    }

    let built;
    let sig;
    try {
      built = await buildWorker(spec);
      const assetsSig = spec.assets ? await assetsSignature(spec.assets.directory) : '';
      const specForSig = { ...spec, crons: spec.crons.map((c) => c.expr) };
      sig = sha256(JSON.stringify(specForSig) + '\0' + built.hash + '\0' + assetsSig);
    } catch (e) {
      return fail(rec, errText(e));
    }

    if (rec.live && rec.live.sig === sig && !force) {
      rec.state = 'running';
      rec.error = null;
      return { name, action: 'unchanged', state: 'running', error: null, serving: true };
    }

    const options = miniflareOptions(spec, built.modules);
    const previous = rec.live;
    const builtAt = previous && previous.bundleHash === built.hash ? previous.builtAt : nowIso();
    let done;
    rec.transition = new Promise((r) => (done = r));
    try {
      if (previous) {
        await drain(rec);
        await stopInstance(rec);
      }
      try {
        const inst = await startInstance(rec, options);
        await writeBuildDir(name, built).catch((e) => emit('build_dir_error', { worker: name, error: errText(e) }));
        rec.live = { ...inst, sig, spec, options, builtAt, startedAt: nowIso(), bundleHash: built.hash };
        rec.state = 'running';
        rec.error = null;
        const action = previous ? 'updated' : isNew ? 'added' : 'started';
        logFor(name).push('info', `worker ${action} (bundle ${built.hash.slice(0, 12)})`, 'runtime');
        emit('worker_started', { worker: name, action, port: inst.port, bundle_hash: built.hash.slice(0, 12) });
        return { name, action, state: 'running', error: null, serving: true };
      } catch (e) {
        const message = `start failed: ${errText(e)}`;
        if (previous) {
          // Roll back to the version that was serving a moment ago.
          try {
            const inst = await startInstance(rec, previous.options);
            rec.live = { ...previous, ...inst, startedAt: nowIso() };
            emit('worker_rolled_back', { worker: name });
          } catch (e2) {
            emit('worker_rollback_failed', { worker: name, error: errText(e2) });
          }
        }
        return fail(rec, message);
      }
    } finally {
      rec.transition = null;
      done();
    }
  } catch (e) {
    return fail(rec, `internal error: ${errText(e)}`);
  }
}

async function removeWorker(name) {
  const rec = workers.get(name);
  if (!rec) return;
  workers.delete(name); // new requests get 404 from here on
  await drain(rec);
  await stopInstance(rec);
  logFor(name).push('info', 'worker removed', 'runtime');
  logBuffers.get(name)?.close();
  logBuffers.delete(name);
  await fsp.rm(path.join(BUILD_DIR, name), { recursive: true, force: true }).catch(() => {});
  emit('worker_removed', { worker: name });
}

// Reads the manifest and applies it. Throws ManifestError when the manifest is
// unusable; in that case nothing has been touched.
function reload({ force = [] } = {}) {
  return reloadMutex.run(async () => {
    let text;
    try {
      text = await fsp.readFile(MANIFEST_PATH, 'utf8');
    } catch (e) {
      throw new ManifestError(`cannot read ${MANIFEST_PATH}: ${e.code || e.message}`);
    }
    const manifest = parseManifestText(text);
    const warnings = [];
    if (manifest.port !== manifestState.port || manifest.controlPort !== manifestState.control_port) {
      warnings.push('port/control_port changes need a container restart; still listening on the old ports');
    }
    const wanted = new Set(manifest.workers.map((w) => w.name));
    for (const s of manifest.workers.flatMap((w) => (Array.isArray(w.services) ? w.services : []))) {
      if (s && typeof s.worker === 'string' && !wanted.has(s.worker)) warnings.push(`service binding target "${s.worker}" is not in the manifest`);
    }
    const results = [];
    for (const name of [...workers.keys()]) {
      if (!wanted.has(name)) {
        await removeWorker(name);
        results.push({ name, action: 'removed', state: null, error: null, serving: false });
      }
    }
    const forceAll = force.includes('*');
    const applied = await mapLimit(manifest.workers, START_CONCURRENCY, (raw) => reconcile(raw, forceAll || force.includes(raw.name)));
    results.push(...applied);
    // Do not keep esbuild's helper process around between reloads.
    await esbuild.stop().catch(() => {});
    manifestState = { ...manifestState, loaded_at: nowIso(), error: null };
    emit('reload', {
      workers: results.length,
      failed: results.filter((r) => r.state === 'error').length,
      changed: results.filter((r) => r.action !== 'unchanged').length,
    });
    return { ok: true, warnings, results };
  });
}

// ---------------------------------------------------------------------------
// Scheduled events
// ---------------------------------------------------------------------------

async function fireScheduled(rec, cron, scheduledTime, source) {
  const started = Date.now();
  let outcome;
  let error = null;
  try {
    if (!rec.live) throw new Error('worker is not running');
    const fetcher = await rec.live.mf.getWorker(rec.name);
    const r = await fetcher.scheduled({ cron, scheduledTime: new Date(scheduledTime) });
    outcome = r?.outcome ?? 'unknown';
  } catch (e) {
    outcome = 'error';
    error = errText(e);
  }
  const ms = Date.now() - started;
  rec.lastScheduled = { cron, at: new Date(scheduledTime).toISOString(), source, outcome, duration_ms: ms, error };
  logFor(rec.name).push(
    outcome === 'ok' ? 'info' : 'error',
    `scheduled "${cron}" (${source}) -> ${outcome} in ${ms} ms${error ? `: ${error}` : ''}`,
    'runtime',
  );
  emit('scheduled', { worker: rec.name, cron, source, outcome, duration_ms: ms, ...(error ? { error } : {}) });
  return { outcome, duration_ms: ms, error };
}

let cronTimer = null;
function scheduleNextTick() {
  if (shuttingDown) return;
  const now = Date.now();
  const next = Math.floor(now / 60000) * 60000 + 60000;
  cronTimer = setTimeout(() => {
    cronTick(next);
    scheduleNextTick();
  }, next - now + 20);
  cronTimer.unref?.();
}

function cronTick(minuteStart) {
  const d = new Date(minuteStart);
  for (const rec of workers.values()) {
    if (rec.state === 'disabled' || !rec.live) continue;
    // Crons of the version that is actually serving.
    for (const c of rec.live.spec.crons) {
      let due = false;
      try {
        due = cronMatches(c, d);
      } catch {
        due = false;
      }
      if (due) fireScheduled(rec, c.expr, minuteStart, 'cron').catch((e) => emit('scheduled_error', { worker: rec.name, error: errText(e) }));
    }
  }
}

// ---------------------------------------------------------------------------
// Data plane (reverse proxy to the worker's workerd socket)
// ---------------------------------------------------------------------------

const upstreamAgent = new http.Agent({ keepAlive: false });
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'expect']);

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body) + '\n';
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

function clientIp(req) {
  const xr = req.headers['x-real-ip'];
  if (typeof xr === 'string' && xr.trim() !== '' && xr.length <= 64 && /^[0-9A-Fa-f:.]+$/.test(xr.trim())) return xr.trim();
  const ra = req.socket.remoteAddress || '';
  return ra.startsWith('::ffff:') ? ra.slice(7) : ra;
}

// Headers the worker sees: the client's, minus hop-by-hop, our own `X-Dpplus-*`
// and miniflare's internal `MF-*` control headers (never trusted from outside).
function upstreamHeaders(req, upgrade) {
  const out = {};
  for (const [k, v] of Object.entries(req.headersDistinct)) {
    if (HOP_BY_HOP.has(k) || k.startsWith('x-dpplus-') || k.startsWith('mf-') || k === 'cf-connecting-ip' || k === 'x-forwarded-proto') continue;
    out[k] = v.length === 1 ? v[0] : v;
  }
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const scheme = proto === 'https' ? 'https' : 'http';
  out['x-forwarded-proto'] = scheme;
  out['cf-connecting-ip'] = clientIp(req);
  out['cf-visitor'] = JSON.stringify({ scheme });
  if (!out.host) out.host = 'localhost';
  if (upgrade) {
    out.connection = 'Upgrade';
    out.upgrade = req.headers.upgrade;
  } else {
    out.connection = 'close';
  }
  return out;
}

// Resolves the target worker. Returns { rec } or { status, body }.
async function resolveTarget(req) {
  const name = req.headers['x-dpplus-worker'];
  if (typeof name !== 'string' || name === '') return { status: 404, body: { error: 'missing_worker_header', message: 'X-Dpplus-Worker header is required' } };
  let rec = workers.get(name);
  if (!rec && !booted) return { status: 503, body: { error: 'starting', worker: name } };
  if (!rec) return { status: 404, body: { error: 'unknown_worker', worker: name } };
  if (rec.transition) {
    await Promise.race([rec.transition, sleep(HOLD_TIMEOUT_MS)]);
    rec = workers.get(name);
    if (!rec) return { status: 404, body: { error: 'unknown_worker', worker: name } };
  }
  if (rec.state === 'disabled') return { status: 503, body: { error: 'worker_disabled', worker: name } };
  if (!rec.live) return { status: 503, body: { error: 'worker_unavailable', worker: name, state: rec.state } };
  return { rec };
}

// Marks responses produced by the runtime itself (never by a worker).
function errorHeaders(target) {
  const h = { 'x-dpplus-error': String(target.body.error) };
  if (target.status === 503) h['retry-after'] = '1';
  return h;
}

function filteredRawHeaders(raw) {
  const out = [];
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i].toLowerCase();
    if (k === 'connection' || k === 'keep-alive' || k === 'transfer-encoding') continue;
    out.push(raw[i], raw[i + 1]);
  }
  return out;
}

async function onDataRequest(req, res) {
  let target;
  try {
    target = await resolveTarget(req);
  } catch (e) {
    target = { status: 500, body: { error: 'internal', message: errText(e) } };
  }
  if (!target.rec) {
    req.resume();
    return sendJson(res, target.status, target.body, errorHeaders(target));
  }
  const rec = target.rec;
  rec.active++;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      rec.active--;
    }
  };
  const up = http.request({
    host: '127.0.0.1',
    port: rec.live.port,
    method: req.method,
    path: req.url,
    headers: upstreamHeaders(req, false),
    setHost: false,
    agent: upstreamAgent,
  });
  up.on('response', (ur) => {
    try {
      res.writeHead(ur.statusCode, ur.statusMessage, filteredRawHeaders(ur.rawHeaders));
    } catch (e) {
      ur.destroy();
      if (!res.headersSent) sendJson(res, 502, { error: 'bad_gateway', worker: rec.name, message: errText(e) }, { 'x-dpplus-error': 'bad_gateway' });
      else res.destroy();
      return;
    }
    res.flushHeaders();
    ur.pipe(res);
    ur.on('error', () => res.destroy());
    ur.on('close', release);
  });
  up.on('error', (e) => {
    release();
    if (!res.headersSent) sendJson(res, 502, { error: 'bad_gateway', worker: rec.name, message: e.code || errText(e) }, { 'x-dpplus-error': 'bad_gateway' });
    else res.destroy();
  });
  res.on('close', () => {
    release();
    if (!res.writableFinished) up.destroy();
  });
  req.on('error', () => up.destroy());
  req.pipe(up);
}

function rawResponse(socket, status, statusText, body) {
  const text = JSON.stringify(body) + '\n';
  socket.end(
    `HTTP/1.1 ${status} ${statusText}\r\ncontent-type: application/json; charset=utf-8\r\nx-dpplus-error: ${body.error}\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`,
  );
}

async function onDataUpgrade(req, socket, head) {
  socket.on('error', () => {});
  let target;
  try {
    target = await resolveTarget(req);
  } catch (e) {
    target = { status: 500, body: { error: 'internal', message: errText(e) } };
  }
  if (!target.rec) return rawResponse(socket, target.status, http.STATUS_CODES[target.status] || 'Error', target.body);
  const rec = target.rec;
  const up = http.request({
    host: '127.0.0.1',
    port: rec.live.port,
    method: req.method,
    path: req.url,
    headers: upstreamHeaders(req, true),
    setHost: false,
    agent: upstreamAgent,
  });
  const headLines = (ur) => {
    let s = '';
    for (let i = 0; i < ur.rawHeaders.length; i += 2) s += `${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}\r\n`;
    return s;
  };
  up.on('upgrade', (ur, usock, uhead) => {
    usock.on('error', () => socket.destroy());
    socket.on('error', () => usock.destroy());
    socket.write(`HTTP/1.1 ${ur.statusCode} ${ur.statusMessage}\r\n${headLines(ur)}\r\n`);
    if (uhead && uhead.length) socket.write(uhead);
    if (head && head.length) usock.write(head);
    usock.pipe(socket);
    socket.pipe(usock);
    usock.on('close', () => socket.destroy());
    socket.on('close', () => usock.destroy());
  });
  up.on('response', (ur) => {
    // The worker answered without upgrading: relay it and close.
    let s = `HTTP/1.1 ${ur.statusCode} ${ur.statusMessage}\r\n`;
    for (let i = 0; i < ur.rawHeaders.length; i += 2) {
      const k = ur.rawHeaders[i].toLowerCase();
      if (k === 'connection' || k === 'keep-alive' || k === 'transfer-encoding' || k === 'content-length') continue;
      s += `${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}\r\n`;
    }
    socket.write(s + 'connection: close\r\n\r\n');
    ur.pipe(socket);
  });
  up.on('error', (e) => {
    if (socket.writable && socket.bytesWritten === 0) rawResponse(socket, 502, 'Bad Gateway', { error: 'bad_gateway', worker: rec.name, message: e.code || errText(e) });
    else socket.destroy();
  });
  up.end();
}

// ---------------------------------------------------------------------------
// Control plane
// ---------------------------------------------------------------------------

function statusBody() {
  return {
    runtime: {
      name: 'dpplus-workers-runtime',
      version: VERSIONS.runtime,
      node: VERSIONS.node,
      miniflare: VERSIONS.miniflare,
      workerd: VERSIONS.workerd,
      wrangler: VERSIONS.wrangler,
      esbuild: VERSIONS.esbuild,
      started_at: STARTED_AT,
      uptime_s: Math.round(process.uptime()),
      pid: process.pid,
    },
    manifest: {
      path: MANIFEST_PATH,
      loaded_at: manifestState.loaded_at,
      error: manifestState.error,
      port: manifestState.port,
      control_port: manifestState.control_port,
    },
    workers: [...workers.values()].map((rec) => ({
      name: rec.name,
      state: rec.state,
      error: rec.error,
      serving: !!rec.live,
      crons: rec.crons.map((c) => c.expr),
      built_at: rec.live?.builtAt ?? null,
      started_at: rec.live?.startedAt ?? null,
      bundle_hash: rec.live?.bundleHash?.slice(0, 12) ?? null,
      runtime_restarts: rec.restarts,
      last_scheduled: rec.lastScheduled,
    })),
  };
}

async function readJsonBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('request body too large'), { status: 413 });
    chunks.push(c);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch {
    throw Object.assign(new Error('request body must be a JSON object'), { status: 400 });
  }
}

function tokenOk(req) {
  if (!CONTROL_TOKEN) return true;
  const got = Buffer.from(String(req.headers.authorization || ''));
  const want = Buffer.from(`Bearer ${CONTROL_TOKEN}`);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function onControlRequest(req, res) {
  const url = new URL(req.url, 'http://control');
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === 'GET /healthz') return sendJson(res, 200, { ok: true });
    if (!tokenOk(req)) {
      req.resume();
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
    if (route === 'GET /status') return sendJson(res, 200, statusBody());

    if (route === 'POST /reload') {
      const body = await readJsonBody(req);
      const force = Array.isArray(body.force) ? body.force.filter((x) => typeof x === 'string') : [];
      try {
        return sendJson(res, 200, await reload({ force }));
      } catch (e) {
        if (e instanceof ManifestError) {
          manifestState = { ...manifestState, error: e.message };
          emit('reload_rejected', { error: e.message });
          return sendJson(res, 400, { ok: false, error: e.message, kept_previous: true });
        }
        throw e;
      }
    }

    if (route === 'POST /scheduled') {
      const body = await readJsonBody(req);
      if (typeof body.worker !== 'string') return sendJson(res, 400, { ok: false, error: '"worker" is required' });
      const rec = workers.get(body.worker);
      if (!rec) return sendJson(res, 404, { ok: false, error: 'unknown_worker', worker: body.worker });
      if (!rec.live) return sendJson(res, 409, { ok: false, error: 'worker_not_running', worker: body.worker, state: rec.state });
      const cron = typeof body.cron === 'string' ? body.cron : '';
      if (cron !== '') {
        try {
          parseCron(cron, rec.live.spec.classic_weekdays);
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: errText(e) });
        }
      }
      const r = await fireScheduled(rec, cron, Date.now(), 'manual');
      return sendJson(res, 200, { ok: r.outcome === 'ok', worker: rec.name, cron, outcome: r.outcome, duration_ms: r.duration_ms, error: r.error });
    }

    if (route === 'GET /logs') {
      const name = url.searchParams.get('worker') || RUNTIME_LOG;
      let tail = Number.parseInt(url.searchParams.get('tail') ?? '200', 10);
      if (!Number.isFinite(tail) || tail < 1) tail = 200;
      tail = Math.min(tail, LOG_BUFFER_LINES);
      if (name !== RUNTIME_LOG && !workers.has(name)) return sendJson(res, 404, { ok: false, error: 'unknown_worker', worker: name });
      return sendJson(res, 200, { worker: name, lines: logFor(name).tail(tail) });
    }

    req.resume();
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  } catch (e) {
    emit('control_error', { route, error: errText(e) });
    if (!res.headersSent) return sendJson(res, e.status || 500, { ok: false, error: errText(e) });
    res.destroy();
  }
}

// ---------------------------------------------------------------------------
// Boot and shutdown
// ---------------------------------------------------------------------------

const STARTED_AT = nowIso();
let dataServer = null;
let controlServer = null;

function listen(server, port, what) {
  return new Promise((resolve, reject) => {
    server.once('error', (e) => reject(new Error(`cannot listen on ${BIND_HOST}:${port} (${what}): ${e.code || e.message}`)));
    server.listen(port, BIND_HOST, () => resolve());
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  emit('shutdown_begin', { signal });
  clearTimeout(cronTimer);
  const closing = [dataServer, controlServer].filter(Boolean).map(
    (s) =>
      new Promise((r) => {
        s.close(() => r());
        s.closeIdleConnections?.();
      }),
  );
  const recs = [...workers.values()];
  await Promise.race([Promise.all(recs.map((rec) => drain(rec))), sleep(2500)]);
  await Promise.race([Promise.allSettled(recs.map((rec) => stopInstance(rec))), sleep(5000)]);
  dataServer?.closeAllConnections?.();
  controlServer?.closeAllConnections?.();
  await Promise.race([Promise.all(closing), sleep(500)]);
  for (const b of logBuffers.values()) b.close();
  emit('shutdown_complete', { signal });
  process.exit(EXIT_OK);
}

async function main() {
  emit('starting', { versions: VERSIONS, data_dir: DATA_DIR, uid: process.getuid?.() ?? null });

  try {
    for (const d of [BUILD_DIR, STATE_DIR, LOGS_DIR]) {
      await fsp.mkdir(d, { recursive: true });
      await fsp.access(d, fs.constants.W_OK | fs.constants.X_OK);
    }
  } catch (e) {
    emit('fatal', { error: `data directory ${DATA_DIR} is not usable: ${errText(e)}`, hint: 'build/, state/ and logs/ must be writable by the container user' });
    process.exit(EXIT_DATA_DIR);
  }
  runtimeLogReady = true;
  emit('data_dir_ok', { data_dir: DATA_DIR });
  await fsp.rm(REGISTRY_DIR, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(REGISTRY_DIR, { recursive: true });
  await fsp.mkdir(TMP_DIR, { recursive: true });

  // Ports come from the manifest once, at boot. A missing or broken manifest
  // is not fatal: the service starts empty and waits for POST /reload.
  try {
    const m = parseManifestText(await fsp.readFile(MANIFEST_PATH, 'utf8'));
    manifestState.port = m.port;
    manifestState.control_port = m.controlPort;
  } catch (e) {
    const msg = e.code === 'ENOENT' ? `${MANIFEST_PATH} does not exist yet` : errText(e);
    manifestState.error = msg;
    emit('manifest_error', { error: msg, phase: 'boot' });
  }

  controlServer = http.createServer((req, res) => {
    onControlRequest(req, res);
  });
  dataServer = http.createServer((req, res) => {
    onDataRequest(req, res).catch((e) => {
      emit('proxy_error', { error: errText(e) });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
      else res.destroy();
    });
  });
  dataServer.on('upgrade', (req, socket, head) => {
    onDataUpgrade(req, socket, head).catch((e) => {
      emit('proxy_error', { error: errText(e) });
      socket.destroy();
    });
  });
  // The reverse proxy in front owns client timeouts; do not cut long uploads/streams here.
  dataServer.requestTimeout = 0;
  dataServer.timeout = 0;
  dataServer.keepAliveTimeout = 75000;
  dataServer.headersTimeout = 76000;
  dataServer.on('clientError', (e, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
  });

  try {
    await listen(controlServer, manifestState.control_port, 'control');
    await listen(dataServer, manifestState.port, 'data');
  } catch (e) {
    emit('fatal', { error: errText(e) });
    process.exit(EXIT_LISTEN);
  }
  emit('listening', { port: manifestState.port, control_port: manifestState.control_port, bind: BIND_HOST, control_token: CONTROL_TOKEN !== '' });

  if (!manifestState.error) {
    try {
      const r = await reload();
      emit('ready', {
        workers: r.results.length,
        running: r.results.filter((x) => x.state === 'running').length,
        failed: r.results.filter((x) => x.state === 'error').length,
        boot_ms: Math.round(process.uptime() * 1000),
      });
    } catch (e) {
      manifestState.error = errText(e);
      emit('manifest_error', { error: errText(e), phase: 'boot' });
      emit('ready', { workers: 0, running: 0, failed: 0, boot_ms: Math.round(process.uptime() * 1000) });
    }
  } else {
    emit('ready', { workers: 0, running: 0, failed: 0, boot_ms: Math.round(process.uptime() * 1000) });
  }
  booted = true;
  scheduleNextTick();
}

onSignal('SIGTERM', () => shutdown('SIGTERM'));
onSignal('SIGINT', () => shutdown('SIGINT'));
onSignal('SIGHUP', () => {
  reload().catch((e) => {
    if (e instanceof ManifestError) manifestState = { ...manifestState, error: e.message };
    emit('reload_rejected', { error: errText(e), source: 'SIGHUP' });
  });
});
// A bug or a misbehaving worker must never take the whole service down.
process.on('uncaughtException', (e) => emit('uncaught_exception', { error: errText(e), stack: String(e?.stack ?? '').slice(0, 2000) }));
process.on('unhandledRejection', (e) => emit('unhandled_rejection', { error: errText(e), stack: String(e?.stack ?? '').slice(0, 2000) }));

main().catch((e) => {
  emit('fatal', { error: errText(e), stack: String(e?.stack ?? '').slice(0, 2000) });
  process.exit(EXIT_FATAL);
});
