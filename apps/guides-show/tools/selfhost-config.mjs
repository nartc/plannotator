#!/usr/bin/env node
/**
 * Generate gitignored `apps/guides-show/wrangler.selfhost.jsonc` from
 * `wrangler.selfhost.example.jsonc` and non-secret environment variables.
 *
 * Required env vars:
 *   CLOUDFLARE_ACCOUNT_ID   32-char hex Cloudflare account ID
 *   GUIDES_WORKER_NAME      Worker name (e.g. `guides`)
 *   GUIDES_SERVICE_ORIGIN   Full https:// origin (e.g. `https://guides.nartchome.workers.dev`)
 *   GUIDES_VIEWER_BUCKET    R2 bucket for immutable /v1/* viewer assets (e.g. `guides-viewer`)
 *   GUIDES_CONTENT_BUCKET   R2 bucket for shared guide bodies & metadata (e.g. `guides-content`)
 *
 * Holds no secrets: set `GUIDE_UPLOAD_TOKEN_SHA256` via `wrangler secret put`
 * (or gitignored `.dev.vars` for local `wrangler dev --local`).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const templatePath = resolve(root, 'wrangler.selfhost.example.jsonc');
const outputPath = resolve(root, 'wrangler.selfhost.jsonc');

function fail(message) {
  process.stderr.write(`selfhost:config: ${message}\n`);
  process.exit(1);
}

function requireEnv(name, pattern, hint) {
  const raw = process.env[name]?.trim() ?? '';
  if (!raw) fail(`missing required env var ${name} (${hint})`);
  if (!pattern.test(raw)) fail(`invalid ${name}=${JSON.stringify(raw)} (${hint})`);
  return raw;
}

const accountId = requireEnv('CLOUDFLARE_ACCOUNT_ID', /^[0-9a-f]{32}$/i, '32-char hex Cloudflare account ID').toLowerCase();
const workerName = requireEnv('GUIDES_WORKER_NAME', /^[a-z0-9][a-z0-9-]{0,62}$/, 'lowercase Cloudflare Worker name');
const serviceOriginRaw = requireEnv('GUIDES_SERVICE_ORIGIN', /^https?:\/\/[^\s/?#\\]+$/, 'full origin without path, e.g. https://guides.nartchome.workers.dev');
const viewerBucket = requireEnv('GUIDES_VIEWER_BUCKET', /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'valid R2 bucket name');
const contentBucket = requireEnv('GUIDES_CONTENT_BUCKET', /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'valid R2 bucket name');

if (viewerBucket === contentBucket) {
  fail('GUIDES_VIEWER_BUCKET and GUIDES_CONTENT_BUCKET must be distinct buckets');
}

let originUrl;
try {
  originUrl = new URL(serviceOriginRaw);
} catch {
  fail(`invalid GUIDES_SERVICE_ORIGIN=${JSON.stringify(serviceOriginRaw)}`);
}
if (originUrl.username || originUrl.password || originUrl.search || originUrl.hash || (originUrl.pathname !== '/' && originUrl.pathname !== '')) {
  fail('GUIDES_SERVICE_ORIGIN must be a bare origin with no path, query, fragment, or credentials');
}
const isLocalOrigin = originUrl.protocol === 'http:' && (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1');
if (originUrl.protocol !== 'https:' && !isLocalOrigin) {
  fail('GUIDES_SERVICE_ORIGIN must use https:// (or http://localhost / http://127.0.0.1 for local dev)');
}
const rawHost = originUrl.hostname.toLowerCase();
if (rawHost.endsWith('.')) {
  fail('GUIDES_SERVICE_ORIGIN hostname must not end with a trailing dot');
}
const host = rawHost.replace(/\.+$/, '');
if (host === 'guides.show' || host.endsWith('.guides.show')) {
  fail('GUIDES_SERVICE_ORIGIN must not target upstream guides.show');
}

const stripJsoncComments = (text) =>
  text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');

const template = JSON.parse(stripJsoncComments(readFileSync(templatePath, 'utf8')));
const isWorkersDevHost = host.endsWith('.workers.dev');
if (isWorkersDevHost) {
  const firstLabel = host.split('.')[0];
  if (firstLabel !== workerName) {
    fail(`GUIDES_SERVICE_ORIGIN host ${JSON.stringify(host)} does not match GUIDES_WORKER_NAME=${JSON.stringify(workerName)}`);
  }
}
const useWorkersDev = isWorkersDevHost || isLocalOrigin;
if (!useWorkersDev && originUrl.port) {
  fail(`custom-domain GUIDES_SERVICE_ORIGIN must not include a non-default port (${originUrl.port})`);
}

const renderedObj = {
  ...template,
  account_id: accountId,
  name: workerName,
  workers_dev: useWorkersDev,
  preview_urls: false,
  routes: useWorkersDev ? [] : [{ pattern: host, custom_domain: true }],
  observability: { enabled: true },
  r2_buckets: [
    { binding: 'VIEWER', bucket_name: viewerBucket },
    { binding: 'GUIDES', bucket_name: contentBucket },
  ],
};

const rendered = `// Written by bun run selfhost:config from wrangler.selfhost.example.jsonc. Holds no secrets.\n${JSON.stringify(renderedObj, null, 2)}\n`;

const leftover = rendered.match(/__[A-Z0-9_]+__/);
if (leftover) {
  fail(`refusing to write config: unreplaced placeholder ${leftover[0]}`);
}

writeFileSync(outputPath, rendered, 'utf8');
process.stdout.write(`Wrote ${outputPath} (worker=${workerName}, origin=${originUrl.origin}, workers_dev=${useWorkersDev})\n`);
