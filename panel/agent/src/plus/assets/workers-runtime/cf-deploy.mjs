#!/usr/bin/env node
// DockPanel Plus - deploy a Worker or a Pages project to real Cloudflare with wrangler.
//
//   node cf-deploy.mjs worker <spec.json> [--dry-run]
//   node cf-deploy.mjs pages  <spec.json>
//
// Credentials come only from the environment (CLOUDFLARE_API_TOKEN and
// CLOUDFLARE_ACCOUNT_ID). They are never written to disk or printed.
// wrangler's output is streamed to stderr; stdout carries exactly one JSON line:
//   {"ok":true,"url":"...","detail":"..."}   or   {"ok":false,"error":"..."}
// Exit codes: 0 deployed, 1 wrangler failed, 2 bad usage/spec/environment.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const WRANGLER_BIN = process.env.DPPLUS_WRANGLER_BIN || path.join(APP_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const TIMEOUT_MS = Number.parseInt(process.env.DPPLUS_DEPLOY_TIMEOUT_MS ?? '', 10) || 10 * 60 * 1000;
const CAPTURE_MAX = 256 * 1024;

const EXIT_OK = 0;
const EXIT_DEPLOY_FAILED = 1;
const EXIT_USAGE = 2;

class UsageError extends Error {}

const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

function secrets() {
  return [process.env.CLOUDFLARE_API_TOKEN, process.env.CLOUDFLARE_API_KEY].filter((s) => typeof s === 'string' && s.length >= 8);
}

function redact(text) {
  let out = text;
  for (const s of secrets()) out = out.split(s).join('***');
  return out;
}

function finish(result, code) {
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = code;
}

function requireStr(spec, key) {
  const v = spec[key];
  if (typeof v !== 'string' || v.trim() === '') throw new UsageError(`spec.${key} must be a non-empty string`);
  return v;
}

function optArray(spec, key) {
  const v = spec[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new UsageError(`spec.${key} must be an array`);
  return v;
}

async function readSpec(file) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (e) {
    throw new UsageError(`cannot read spec ${file}: ${e.code || e.message}`);
  }
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`spec is not valid JSON: ${e.message}`);
  }
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new UsageError('spec must be a JSON object');
  return spec;
}

async function requireDir(dir, what) {
  const st = await fsp.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw new UsageError(`${what} ${dir} is not a directory`);
}

// Builds the wrangler configuration for `wrangler deploy` from a worker spec.
export function workerConfig(spec) {
  const name = requireStr(spec, 'name');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new UsageError('spec.name must be lowercase letters, digits and dashes (max 63)');
  const dir = path.resolve(requireStr(spec, 'dir'));
  const main = path.resolve(dir, requireStr(spec, 'main'));
  if (main !== dir && !main.startsWith(dir + path.sep)) throw new UsageError('spec.main must be inside spec.dir');
  const compatDate = requireStr(spec, 'compatibility_date');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(compatDate)) throw new UsageError('spec.compatibility_date must look like YYYY-MM-DD');

  const config = {
    name,
    main,
    compatibility_date: compatDate,
    workers_dev: spec.workers_dev === undefined ? true : Boolean(spec.workers_dev),
    send_metrics: false,
  };
  const flags = optArray(spec, 'compatibility_flags');
  if (flags.length) config.compatibility_flags = flags.map(String);

  if (spec.vars !== undefined && spec.vars !== null) {
    if (typeof spec.vars !== 'object' || Array.isArray(spec.vars)) throw new UsageError('spec.vars must be an object');
    if (Object.keys(spec.vars).length) config.vars = spec.vars;
  }

  const kv = optArray(spec, 'kv').map((k, i) => {
    if (!k || typeof k.binding !== 'string' || typeof k.id !== 'string') throw new UsageError(`spec.kv[${i}] needs "binding" and "id"`);
    return { binding: k.binding, id: k.id };
  });
  if (kv.length) config.kv_namespaces = kv;

  const d1 = optArray(spec, 'd1').map((d, i) => {
    if (!d || typeof d.binding !== 'string' || typeof d.database_name !== 'string' || typeof d.database_id !== 'string') {
      throw new UsageError(`spec.d1[${i}] needs "binding", "database_name" and "database_id"`);
    }
    return { binding: d.binding, database_name: d.database_name, database_id: d.database_id };
  });
  if (d1.length) config.d1_databases = d1;

  const r2 = optArray(spec, 'r2').map((b, i) => {
    if (!b || typeof b.binding !== 'string' || typeof b.bucket_name !== 'string') throw new UsageError(`spec.r2[${i}] needs "binding" and "bucket_name"`);
    return { binding: b.binding, bucket_name: b.bucket_name };
  });
  if (r2.length) config.r2_buckets = r2;

  const routes = optArray(spec, 'routes').map((r, i) => {
    if (!r || typeof r.pattern !== 'string' || r.pattern === '') throw new UsageError(`spec.routes[${i}] needs "pattern"`);
    const route = { pattern: r.pattern };
    if (r.custom_domain) route.custom_domain = true;
    if (typeof r.zone_name === 'string' && r.zone_name !== '') route.zone_name = r.zone_name;
    if (!route.custom_domain && !route.zone_name) throw new UsageError(`spec.routes[${i}] needs "zone_name" or "custom_domain": true`);
    return route;
  });
  if (routes.length) config.routes = routes;

  // Optional extras that mirror the local runtime's manifest.
  const dos = optArray(spec, 'durable_objects').map((d, i) => {
    if (!d || typeof d.name !== 'string' || typeof d.class_name !== 'string') throw new UsageError(`spec.durable_objects[${i}] needs "name" and "class_name"`);
    return { name: d.name, class_name: d.class_name };
  });
  if (dos.length) {
    config.durable_objects = { bindings: dos };
    config.migrations = Array.isArray(spec.migrations) && spec.migrations.length
      ? spec.migrations
      : [{ tag: 'v1', new_sqlite_classes: [...new Set(dos.map((d) => d.class_name))] }];
  }
  const services = optArray(spec, 'services').map((s, i) => {
    if (!s || typeof s.binding !== 'string' || typeof s.worker !== 'string') throw new UsageError(`spec.services[${i}] needs "binding" and "worker"`);
    return s.entrypoint ? { binding: s.binding, service: s.worker, entrypoint: s.entrypoint } : { binding: s.binding, service: s.worker };
  });
  if (services.length) config.services = services;
  const crons = optArray(spec, 'crons').map(String);
  if (crons.length) config.triggers = { crons };
  if (typeof spec.assets === 'string' && spec.assets !== '') {
    config.assets = { directory: path.resolve(dir, spec.assets), binding: 'ASSETS' };
  }
  return { config, dir, main };
}

// Runs wrangler, streaming its output to stderr. Resolves { code, output }.
function runWrangler(args, { cwd, home }) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      // A private HOME keeps wrangler away from any stored OAuth login and
      // keeps its logs/caches out of the real home directory.
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      WRANGLER_SEND_METRICS: 'false',
      CI: 'true',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    };
    let output = '';
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output });
    };
    process.stderr.write(`[cf-deploy] wrangler ${args.join(' ')}\n`);
    const child = spawn(process.execPath, [WRANGLER_BIN, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (chunk) => {
      const text = stripAnsi(redact(chunk.toString('utf8')));
      process.stderr.write(text);
      if (output.length < CAPTURE_MAX) output += text;
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      output += `\n[cf-deploy] timed out after ${TIMEOUT_MS} ms\n`;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.on('error', (e) => {
      output += `\n[cf-deploy] cannot start wrangler: ${e.message}\n`;
      done(127);
    });
    child.on('close', (code, signal) => done(code ?? (signal ? 137 : 1)));
  });
}

// The most useful part of a failed wrangler run: its [ERROR] blocks.
function errorSummary(output) {
  const lines = stripAnsi(output).split(/\r?\n/);
  const picked = [];
  let inError = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/\[ERROR\]/.test(line) || /^✘/.test(line) || /^X \[ERROR\]/.test(line)) {
      inError = true;
      picked.push(line.replace(/^[✘X]\s*/, ''));
      continue;
    }
    if (inError) {
      if (line === '' && picked.length && picked[picked.length - 1] === '') inError = false;
      else if (/^(🪵|If you think this is a bug|Logs were written|\[cf-deploy\])/u.test(line)) inError = false;
      else picked.push(line);
    }
  }
  let text = picked.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text === '') text = lines.map((l) => l.trim()).filter(Boolean).slice(-8).join('\n');
  if (text.length > 2000) text = text.slice(0, 2000) + '...';
  return text || 'wrangler failed without output';
}

function firstMatch(output, patterns) {
  const text = stripAnsi(output);
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[1] ?? m[0];
  }
  return '';
}

function requireCredentials() {
  const missing = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'].filter((k) => !process.env[k]);
  if (missing.length) throw new UsageError(`missing environment variable(s): ${missing.join(', ')}`);
}

async function deployWorker(spec, tmp, { dryRun }) {
  const { config, dir, main } = workerConfig(spec);
  await requireDir(dir, 'spec.dir');
  if (!fs.existsSync(main)) throw new UsageError(`spec.main ${main} does not exist`);
  if (!dryRun) requireCredentials();

  const configPath = path.join(tmp, 'wrangler.json');
  await fsp.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  const args = ['deploy', '--config', configPath];
  if (dryRun) args.push('--dry-run', '--outdir', path.join(tmp, 'out'));
  const { code, output } = await runWrangler(args, { cwd: tmp, home: path.join(tmp, 'home') });
  if (code !== 0) return { result: { ok: false, error: errorSummary(output) }, code: EXIT_DEPLOY_FAILED };

  if (dryRun) {
    return { result: { ok: true, url: '', detail: `dry run ok: wrangler accepted the generated config for "${config.name}" and bundled ${path.basename(main)}` }, code: EXIT_OK };
  }
  let url = firstMatch(output, [/(https:\/\/[^\s]+\.workers\.dev)/]);
  if (url === '' && config.routes?.length) {
    const p = config.routes[0].pattern.replace(/\/\*$/, '').replace(/\*$/, '');
    url = `https://${p}`;
  }
  const version = firstMatch(output, [/Current Version ID:\s*([0-9a-f-]+)/i, /Current Deployment ID:\s*([0-9a-f-]+)/i]);
  const detail = [`deployed worker "${config.name}"`, version ? `version ${version}` : '', config.routes?.length ? `routes: ${config.routes.map((r) => r.pattern).join(', ')}` : '']
    .filter(Boolean)
    .join('; ');
  return { result: { ok: true, url, detail }, code: EXIT_OK };
}

async function deployPages(spec, tmp) {
  const project = requireStr(spec, 'project');
  if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(project)) throw new UsageError('spec.project must be lowercase letters, digits and dashes (max 58)');
  const dir = path.resolve(requireStr(spec, 'dir'));
  await requireDir(dir, 'spec.dir');
  const branch = typeof spec.branch === 'string' && spec.branch !== '' ? spec.branch : 'main';
  if (!/^[A-Za-z0-9._\/-]{1,100}$/.test(branch) || branch.startsWith('-')) throw new UsageError('spec.branch contains unsupported characters');
  requireCredentials();
  const home = path.join(tmp, 'home');

  let created = false;
  if (spec.create_if_missing) {
    const r = await runWrangler(['pages', 'project', 'create', project, '--production-branch', branch], { cwd: tmp, home });
    if (r.code === 0) created = true;
    else if (!/already exists/i.test(stripAnsi(r.output))) {
      return { result: { ok: false, error: `could not create Pages project "${project}": ${errorSummary(r.output)}` }, code: EXIT_DEPLOY_FAILED };
    }
  }
  const { code, output } = await runWrangler(['pages', 'deploy', dir, '--project-name', project, '--branch', branch, '--commit-dirty=true'], { cwd: tmp, home });
  if (code !== 0) return { result: { ok: false, error: errorSummary(output) }, code: EXIT_DEPLOY_FAILED };
  const url = firstMatch(output, [/(https:\/\/[^\s]+\.pages\.dev)/]);
  const alias = firstMatch(output, [/alias URL:\s*(https:\/\/[^\s]+)/i]);
  const detail = [`deployed Pages project "${project}" (branch ${branch})`, created ? 'project created' : '', alias ? `alias ${alias}` : ''].filter(Boolean).join('; ');
  return { result: { ok: true, url, detail }, code: EXIT_OK };
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const [kind, specFile] = argv.filter((a) => !a.startsWith('--'));
  let tmp = null;
  try {
    if (!['worker', 'pages'].includes(kind) || !specFile) {
      throw new UsageError('usage: node cf-deploy.mjs worker <spec.json> [--dry-run] | node cf-deploy.mjs pages <spec.json>');
    }
    if (dryRun && kind !== 'worker') throw new UsageError('--dry-run is only supported for "worker"');
    const spec = await readSpec(specFile);
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dpplus-cf-deploy-'));
    await fsp.mkdir(path.join(tmp, 'home'), { recursive: true });
    const { result, code } = kind === 'worker' ? await deployWorker(spec, tmp, { dryRun }) : await deployPages(spec, tmp);
    if (result.error) result.error = redact(result.error);
    finish(result, code);
  } catch (e) {
    const usage = e instanceof UsageError;
    finish({ ok: false, error: redact(String(e?.message ?? e)) }, usage ? EXIT_USAGE : EXIT_DEPLOY_FAILED);
  } finally {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
