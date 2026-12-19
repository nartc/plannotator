/**
 * Self-hosted Cloudflare Worker entrypoint for Guided Review sharing.
 *
 * Wraps the upstream Worker (`./index.ts`) without modifying it so fork merges
 * stay clean. Enforces:
 * - fail-closed Bearer upload auth on `POST /api/g` via `GUIDE_UPLOAD_TOKEN_SHA256`
 *   (`503` when unset/malformed, `401` when missing/mismatched),
 * - encrypted-only uploads unless `ALLOW_PLAIN_UPLOADS === "true"` (`400`),
 * - default 30-day TTL (`2_592_000`s) when `ttlSeconds` is omitted (preserving
 *   explicit per-upload `--ttl` durations, shorter or longer),
 * - minimal `noindex` landing page on `GET /` naming the serving host,
 * - unchanged public reads (`/g/:id`, `/api/g/:id`, `/v1/*`), CORS preflight,
 *   `/healthz`, and per-guide `deleteToken` removal (`DELETE /api/g/:id`).
 *
 * Keep named runtime exports absent: workerd rejects non-function named exports
 * from the Worker entry module (`./index.ts`).
 */

import { GUIDE_SHARE_CORS_HEADERS, MAX_SHARED_GUIDE_BYTES, sha256Hex } from '../share/core/handler';
import worker, { type Env } from './index';

export interface SelfHostEnv extends Env {
  /** Lowercase 64-char hex SHA-256 of the upload Bearer token (Worker secret). */
  GUIDE_UPLOAD_TOKEN_SHA256?: string;
  /** Set to "true" to permit unencrypted "plain" uploads; defaults to disabled. */
  ALLOW_PLAIN_UPLOADS?: string;
}

const DEFAULT_SELFHOST_TTL_SECONDS = 2_592_000; // 30 days
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bearerToken(req: Request): string | null {
  const auth = req.headers.get('authorization');
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function errorJson(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...GUIDE_SHARE_CORS_HEADERS,
    },
  });
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function landingResponse(req: Request, host: string): Response {
  const safeHost = escapeHtml(host);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>${safeHost}</title></head><body><h1>${safeHost}</h1><p>Self-hosted Plannotator Guided Review host.</p></body></html>`;
  return new Response(req.method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

export default {
  async fetch(req: Request, env: SelfHostEnv): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if ((path === '/' || path === '' || path === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      return landingResponse(req, url.host);
    }

    if (req.method === 'POST' && path === '/api/g') {
      const expectedHash = typeof env.GUIDE_UPLOAD_TOKEN_SHA256 === 'string' ? env.GUIDE_UPLOAD_TOKEN_SHA256.trim() : '';
      if (!SHA256_HEX_PATTERN.test(expectedHash)) {
        return errorJson(503, { error: 'upload auth misconfigured' });
      }

      const token = bearerToken(req);
      if (!token) {
        return errorJson(401, { error: 'unauthorized' });
      }
      const actualHash = await sha256Hex(token);
      if (!constantTimeEqual(actualHash, expectedHash.toLowerCase())) {
        return errorJson(401, { error: 'unauthorized' });
      }

      const declared = Number(req.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_SHARED_GUIDE_BYTES * 2) {
        return errorJson(413, { error: 'too large', maxBytes: MAX_SHARED_GUIDE_BYTES });
      }

      let rawBody: string;
      try {
        rawBody = await req.text();
      } catch {
        return errorJson(400, { error: 'could not read request body' });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return errorJson(400, { error: 'body must be JSON' });
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return errorJson(400, { error: 'body must be a JSON object' });
      }

      const record = parsed as Record<string, unknown>;
      if (env.ALLOW_PLAIN_UPLOADS !== 'true' && record.mode !== 'encrypted') {
        return errorJson(400, { error: 'plain uploads disabled on this host' });
      }

      const headers = new Headers(req.headers);
      let forwardBody = rawBody;
      if (record.ttlSeconds === undefined) {
        forwardBody = JSON.stringify({ ...record, ttlSeconds: DEFAULT_SELFHOST_TTL_SECONDS });
        headers.delete('content-length');
      }

      const forwardReq = new Request(req.url, {
        method: req.method,
        headers,
        body: forwardBody,
      });
      const response = await worker.fetch(forwardReq, env);
      if (response.status >= 400) {
        const normalizedHeaders = new Headers(response.headers);
        normalizedHeaders.set('Cache-Control', 'no-store');
        for (const [k, v] of Object.entries(GUIDE_SHARE_CORS_HEADERS)) {
          if (!normalizedHeaders.has(k)) normalizedHeaders.set(k, v);
        }
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: normalizedHeaders,
        });
      }
      return response;
    }

    return worker.fetch(req, env);
  },
} satisfies ExportedHandler<SelfHostEnv>;
