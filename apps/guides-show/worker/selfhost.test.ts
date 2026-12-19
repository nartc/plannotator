import { describe, expect, test } from 'bun:test';
import { FIXTURE_V1_LOCAL } from '@plannotator/core/guide-format-fixtures';
import { GUIDE_PAYLOAD_META_NAME } from '@plannotator/core/guide-format';
import { GUIDE_SHARE_CORS_HEADERS, MAX_SHARED_GUIDE_BYTES, sha256Hex } from '../share/core/handler';
import selfhost, { type SelfHostEnv } from './selfhost';

class FakeBucket {
  constructor(private objects: Record<string, string> = {}) {}
  async head(key: string) {
    const body = this.objects[key];
    return body === undefined ? null : { key, size: body.length, httpEtag: `"${key}"` };
  }
  async get(key: string) {
    const body = this.objects[key];
    return body === undefined ? null : { key, size: body.length, httpEtag: `"${key}"`, body, text: async () => body };
  }
  async put(key: string, value: string) {
    this.objects[key] = value;
    return { key };
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) delete this.objects[key];
  }
}

const VALID_TOKEN = 'test-selfhost-upload-token-0123456789';
const VALID_TOKEN_HASH = await sha256Hex(VALID_TOKEN);
const ORIGIN = 'https://guides.nartchome.workers.dev';

function makeEnv(overrides: Partial<SelfHostEnv> = {}): SelfHostEnv {
  return {
    VIEWER: new FakeBucket({ 'v1/viewer.abc.js': 'console.log(1)', 'v1/viewer.abc.css': 'body{}' }) as unknown as R2Bucket,
    GUIDES: new FakeBucket() as unknown as R2Bucket,
    ASSETS: { fetch: async () => new Response('upstream landing', { status: 200 }) } as unknown as Fetcher,
    GUIDE_UPLOAD_TOKEN_SHA256: VALID_TOKEN_HASH,
    ALLOW_PLAIN_UPLOADS: 'false',
    ...overrides,
  };
}

function makeStreamingPost(body: string, headers: Record<string, string> = {}): Request {
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Request(`${ORIGIN}/api/g`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: stream,
  });
}

describe('selfhost worker', () => {
  test('exports only default at runtime (workerd entry invariant)', async () => {
    const mod = await import('./selfhost');
    expect(Object.keys(mod)).toEqual(['default']);
  });

  test('POST /api/g fails closed with 503 + CORS + no-store when GUIDE_UPLOAD_TOKEN_SHA256 is missing or malformed', async () => {
    for (const bad of [undefined, '', 'not-a-sha256', 'z'.repeat(64)]) {
      const res = await selfhost.fetch(
        makeStreamingPost(JSON.stringify({ mode: 'encrypted', data: 'abc' }), { Authorization: `Bearer ${VALID_TOKEN}` }),
        makeEnv({ GUIDE_UPLOAD_TOKEN_SHA256: bad }),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe(GUIDE_SHARE_CORS_HEADERS['Access-Control-Allow-Origin']);
      expect(await res.json()).toEqual({ error: 'upload auth misconfigured' });
    }
  });

  test('POST /api/g rejects missing or wrong Bearer token with 401 + CORS + no-store', async () => {
    const env = makeEnv();
    for (const auth of [undefined, 'Basic abc', 'Bearer ', 'Bearer wrong-token']) {
      const headers: Record<string, string> = auth ? { Authorization: auth } : {};
      const res = await selfhost.fetch(makeStreamingPost(JSON.stringify({ mode: 'encrypted', data: 'abc' }), headers), env);
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
  });

  test('POST /api/g enforces declared Content-Length limit with 413 before reading body', async () => {
    const env = makeEnv();
    const res = await selfhost.fetch(
      new Request(`${ORIGIN}/api/g`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${VALID_TOKEN}`,
          'Content-Length': String(MAX_SHARED_GUIDE_BYTES * 2 + 1),
        },
        body: '{}',
      }),
      env,
    );
    expect(res.status).toBe(413);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  test('POST /api/g rejects plain uploads and invalid JSON with 400 + CORS + no-store when ALLOW_PLAIN_UPLOADS !== true', async () => {
    const env = makeEnv();
    const plain = await selfhost.fetch(
      makeStreamingPost(JSON.stringify({ mode: 'plain', data: JSON.stringify(FIXTURE_V1_LOCAL) }), { Authorization: `Bearer ${VALID_TOKEN}` }),
      env,
    );
    expect(plain.status).toBe(400);
    expect(plain.headers.get('Cache-Control')).toBe('no-store');
    expect(plain.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await plain.json()).toEqual({ error: 'plain uploads disabled on this host' });

    const invalid = await selfhost.fetch(makeStreamingPost('{nope', { Authorization: `Bearer ${VALID_TOKEN}` }), env);
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('Access-Control-Allow-Origin')).toBe('*');

    // Delegated upstream errors (e.g. invalid ttlSeconds) also carry Cache-Control: no-store and CORS.
    const badTtl = await selfhost.fetch(
      makeStreamingPost(JSON.stringify({ mode: 'encrypted', data: 'AbCdEf0123456789_-', ttlSeconds: -5 }), {
        Authorization: `Bearer ${VALID_TOKEN}`,
      }),
      env,
    );
    expect(badTtl.status).toBe(400);
    expect(badTtl.headers.get('Cache-Control')).toBe('no-store');
    expect(badTtl.headers.get('Access-Control-Allow-Origin')).toBe('*');

    // Explicit ttlSeconds: null is preserved (no expiry, not overwritten with 30d default).
    const nullTtl = await selfhost.fetch(
      makeStreamingPost(JSON.stringify({ mode: 'encrypted', data: 'AbCdEf0123456789_-', ttlSeconds: null }), {
        Authorization: `Bearer ${VALID_TOKEN}`,
      }),
      env,
    );
    expect(nullTtl.status).toBe(201);
    const nullTtlBody = (await nullTtl.json()) as { expiresAt?: string };
    expect(nullTtlBody.expiresAt).toBeUndefined();
  });

  test('POST /api/g forwards single-use stream encrypted upload, injects 30d default TTL when omitted, and preserves explicit ttlSeconds', async () => {
    const env = makeEnv();
    const beforeMs = Date.now();
    const defaultTtlRes = await selfhost.fetch(
      makeStreamingPost(JSON.stringify({ mode: 'encrypted', data: 'AbCdEf0123456789_-' }), {
        Authorization: `Bearer ${VALID_TOKEN}`,
      }),
      env,
    );
    expect(defaultTtlRes.status).toBe(201);
    const createdDefault = (await defaultTtlRes.json()) as { id: string; url: string; deleteToken: string; expiresAt?: string };
    expect(createdDefault.url).toBe(`${ORIGIN}/g/${createdDefault.id}`);
    expect(createdDefault.expiresAt).toBeDefined();
    const deltaDefault = Date.parse(createdDefault.expiresAt!) - beforeMs;
    expect(deltaDefault).toBeGreaterThanOrEqual(2_591_990 * 1000);
    expect(deltaDefault).toBeLessThanOrEqual(2_592_010 * 1000);

    // Explicit shorter and longer TTLs are preserved unchanged.
    for (const explicitTtl of [3600, 90 * 86_400]) {
      const t0 = Date.now();
      const res = await selfhost.fetch(
        makeStreamingPost(JSON.stringify({ mode: 'encrypted', data: 'AbCdEf0123456789_-', ttlSeconds: explicitTtl }), {
          Authorization: `Bearer ${VALID_TOKEN}`,
        }),
        env,
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { expiresAt?: string };
      const delta = Date.parse(body.expiresAt!) - t0;
      expect(delta).toBeGreaterThanOrEqual((explicitTtl - 10) * 1000);
      expect(delta).toBeLessThanOrEqual((explicitTtl + 10) * 1000);
    }

    // Public reads require no auth.
    const page = await selfhost.fetch(new Request(`${ORIGIN}/g/${createdDefault.id}`), env);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(GUIDE_PAYLOAD_META_NAME);

    const payload = await selfhost.fetch(new Request(`${ORIGIN}/api/g/${createdDefault.id}`), env);
    expect(payload.status).toBe(200);
    expect(await payload.text()).toBe('AbCdEf0123456789_-');

    // Public CORS preflight and viewer assets require no auth.
    expect((await selfhost.fetch(new Request(`${ORIGIN}/api/g`, { method: 'OPTIONS' }), env)).status).toBe(204);
    expect((await selfhost.fetch(new Request(`${ORIGIN}/v1/viewer.abc.js`), env)).status).toBe(200);
    expect((await selfhost.fetch(new Request(`${ORIGIN}/healthz`), env)).status).toBe(200);

    // Per-guide delete token removes the guide; subsequent GET is 404.
    const del = await selfhost.fetch(
      new Request(`${ORIGIN}/api/g/${createdDefault.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${createdDefault.deleteToken}` },
      }),
      env,
    );
    expect(del.status).toBe(204);
    expect((await selfhost.fetch(new Request(`${ORIGIN}/api/g/${createdDefault.id}`), env)).status).toBe(404);
  });

  test('GET / and /index.html return minimal noindex landing naming serving host without upstream site', async () => {
    const env = makeEnv();
    for (const p of ['/', '/index.html']) {
      const res = await selfhost.fetch(new Request(`${ORIGIN}${p}`), env);
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Robots-Tag')).toContain('noindex');
      const html = await res.text();
      expect(html).toContain('guides.nartchome.workers.dev');
      expect(html).not.toContain('upstream landing');
    }
  });
});
