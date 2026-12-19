#!/usr/bin/env bun
/**
 * Isolated localhost smoke test for the compiled Plannotator CLI and strict
 * self-host sharing against a local `wrangler dev --local` Worker.
 *
 * Usage:
 *   DISPOSABLE_UPLOAD_TOKEN=... bun apps/guides-show/tools/smoke-selfhost-cli.ts \
 *     --bin /tmp/plannotator-dev --origin http://localhost:8787
 *
 * Guarantees:
 * - Never touches real `~/.plannotator` or real `/Library/Application Support/Plannotator/managed-settings.json`
 * - Uses `NO_BROWSER` from `tests/helpers/no-browser.ts` and `PLANNOTATOR_RELAY_URL=http://127.0.0.1:9`
 * - Verifies compiled binary `--help`, verifies SHA-256 of DISPOSABLE_UPLOAD_TOKEN matches `.dev.vars`
 *   when present, runs an isolated in-process strict CLI share/unshare with `__setManagedSettingsPathForTest`,
 *   and asserts every outbound request targets `--origin`.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildGuideSnapshot } from '@plannotator/core/guide-format';
import { FIXTURE_V1_LOCAL } from '@plannotator/core/guide-format-fixtures';
import { __setManagedSettingsPathForTest } from '../../../packages/shared/config';
import { runGuideCli } from '../../../packages/server/guide/guide-cli';
import { NO_BROWSER } from '../../../tests/helpers/no-browser';

const args = process.argv.slice(2);
const opt = (name: string, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};

const binPath = opt('--bin');
const origin = opt('--origin', 'http://localhost:8787').replace(/\/+$/, '');
const token = process.env.DISPOSABLE_UPLOAD_TOKEN?.trim() ?? '';

if (!token) {
  console.error('smoke-selfhost-cli: DISPOSABLE_UPLOAD_TOKEN env var is required.');
  process.exit(1);
}

const originUrl = new URL(origin);
if (originUrl.hostname !== 'localhost' && originUrl.hostname !== '127.0.0.1') {
  console.error(`smoke-selfhost-cli: refusing non-localhost origin ${origin}`);
  process.exit(1);
}

const devVarsPath = resolve(import.meta.dirname, '../.dev.vars');
if (!existsSync(devVarsPath)) {
  console.error('smoke-selfhost-cli: apps/guides-show/.dev.vars is required to verify DISPOSABLE_UPLOAD_TOKEN digest');
  process.exit(1);
}
const devVars = readFileSync(devVarsPath, 'utf-8');
const match = /^GUIDE_UPLOAD_TOKEN_SHA256\s*=\s*([0-9a-f]{64})\s*$/im.exec(devVars);
if (!match) {
  console.error('smoke-selfhost-cli: apps/guides-show/.dev.vars is missing a valid 64-hex GUIDE_UPLOAD_TOKEN_SHA256');
  process.exit(1);
}
const expected = createHash('sha256').update(token, 'utf8').digest('hex');
if (expected !== match[1]!.toLowerCase()) {
  console.error('smoke-selfhost-cli: DISPOSABLE_UPLOAD_TOKEN SHA-256 does not match apps/guides-show/.dev.vars');
  process.exit(1);
}

const smokeDir = mkdtempSync(join(tmpdir(), 'plannotator-selfhost-smoke-'));
const homeDir = join(smokeDir, 'home');
const dataDir = join(smokeDir, 'data');
mkdirSync(homeDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

const prevDataDir = process.env.PLANNOTATOR_DATA_DIR;
const prevManaged = __setManagedSettingsPathForTest(join(smokeDir, 'no-managed-settings.json'));

try {
  // 1. Compiled binary startup & help check in isolated scratch environment.
  if (binPath) {
    const proc = Bun.spawnSync([binPath, 'guide', '--help'], {
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: homeDir,
        PLANNOTATOR_DATA_DIR: dataDir,
        PLANNOTATOR_TEST_SANDBOX: smokeDir,
        PLANNOTATOR_BROWSER: NO_BROWSER,
        PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9',
      },
    });
    if (proc.exitCode !== 0) {
      console.error(`compiled binary guide --help failed (exit ${proc.exitCode}):\n${proc.stderr.toString()}`);
      process.exit(1);
    }
    const helpText = `${proc.stdout.toString()}${proc.stderr.toString()}`;
    if (!helpText.includes('--inbox-message')) {
      console.error('compiled binary guide --help missing --inbox-message flag');
      process.exit(1);
    }
    console.log(`ok: compiled binary ${binPath} guide --help exited 0`);
  }

  // 2. Build a valid v4+v6 snapshot fixture on disk.
  const { reviewed: _r, ...base } = FIXTURE_V1_LOCAL.guide;
  const cleanPatch = [
    'diff --git a/src/auth.ts b/src/auth.ts',
    'index 1111111..2222222 100644',
    '--- a/src/auth.ts',
    '+++ b/src/auth.ts',
    '@@ -1,3 +1,5 @@',
    ' export function refresh(token: string) {',
    '-  return token;',
    '+  if (!token) throw new Error("missing token");',
    '+  const html = "</script><!--";',
    '+  return token + "!";',
    ' }',
    'diff --git a/package.json b/package.json',
    'index 3333333..4444444 100644',
    '--- a/package.json',
    '+++ b/package.json',
    '@@ -1,3 +1,4 @@',
    ' {',
    '-  "name": "demo"',
    '+  "name": "demo",',
    '+  "version": "1.0.1"',
    ' }',
    '',
  ].join('\n');
  const snap = buildGuideSnapshot({
    guide: {
      ...base,
      sections: [
        {
          ...base.sections[0]!,
          diffs: [{ ...base.sections[0]!.diffs[0]!, notes: [{ lineStart: 2, lineEnd: 4, text: 'Smoke test author note.' }] }],
        },
        base.sections[1]!,
      ],
    },
    reviewed: [false, false],
    review: { rawPatch: cleanPatch, gitRef: 'main..HEAD', source: FIXTURE_V1_LOCAL.source },
    threadNotes: [{ file: 'src/auth.ts', side: 'new', lineStart: 2, lineEnd: 3, text: 'Smoke test thread note.', agent: 'Claude Code' }],
    exportedAt: FIXTURE_V1_LOCAL.exportedAt,
  });
  const snapPath = join(smokeDir, 'smoke-v6.json');
  writeFileSync(snapPath, JSON.stringify(snap), 'utf-8');

  // 3. Guard every outbound request to stay strictly on `origin`.
  const seenUrls: Array<{ method: string; url: string; status: number }> = [];
  const guardedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);
    if (parsed.origin !== originUrl.origin) {
      throw new Error(`Unexpected outbound request outside ${originUrl.origin}: ${urlStr}`);
    }
    const res = await fetch(input, init);
    seenUrls.push({ method: init?.method ?? 'GET', url: urlStr, status: res.status });
    return res;
  }) as typeof fetch;

  process.env.PLANNOTATOR_DATA_DIR = dataDir;
  const env: NodeJS.ProcessEnv = {
    PLANNOTATOR_DATA_DIR: dataDir,
    PLANNOTATOR_GUIDE_SHARE_STRICT: '1',
    PLANNOTATOR_GUIDE_SHARE_URL: origin,
    PLANNOTATOR_GUIDE_SHARE_TOKEN: token,
  };

  const shared = await runGuideCli(['share', '--snapshot', snapPath, '--json'], env, smokeDir, { fetch: guardedFetch });
  if (shared.code !== 0) {
    console.error(`strict CLI share failed (exit ${shared.code}): ${shared.stderr}`);
    process.exit(1);
  }
  const created = JSON.parse(shared.stdout!) as { id: string; url: string; deleteToken: string; expiresAt?: string };
  if (!created.url.startsWith(`${origin}/g/${created.id}#key=`)) {
    console.error(`unexpected share URL: ${created.url}`);
    process.exit(1);
  }
  if (!created.expiresAt) {
    console.error('expected default 30d expiresAt from selfhost worker');
    process.exit(1);
  }
  console.log(`ok: strict CLI share -> ${created.url.split('#')[0]}#key=... (expires ${created.expiresAt})`);

  const removed = await runGuideCli(['unshare', created.id, '--token', created.deleteToken], env, smokeDir, { fetch: guardedFetch });
  if (removed.code !== 0) {
    console.error(`strict CLI unshare failed (exit ${removed.code}): ${removed.stderr}`);
    process.exit(1);
  }
  const deleteCall = seenUrls.find((c) => c.method === 'DELETE' && c.url === `${origin}/api/g/${created.id}`);
  if (!deleteCall || deleteCall.status !== 204) {
    console.error(`expected HTTP 204 DELETE /api/g/${created.id}, saw ${JSON.stringify(deleteCall)}`);
    process.exit(1);
  }
  const afterDel = await guardedFetch(`${origin}/api/g/${created.id}`, { redirect: 'manual' });
  if (afterDel.status !== 404) {
    console.error(`expected 404 after unshare, got ${afterDel.status}`);
    process.exit(1);
  }
  console.log(`ok: strict CLI unshare -> 204, subsequent GET /api/g/${created.id} -> 404 (${seenUrls.length} guarded requests, all to ${origin})`);
} finally {
  __setManagedSettingsPathForTest(prevManaged);
  if (prevDataDir === undefined) delete process.env.PLANNOTATOR_DATA_DIR;
  else process.env.PLANNOTATOR_DATA_DIR = prevDataDir;
  rmSync(smokeDir, { recursive: true, force: true });
}
