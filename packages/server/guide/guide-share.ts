/**
 * Guide share — upload a portable Guided Review snapshot to a guide host
 * (guides.show, or your own deployment of its Worker) and remove it again.
 * Implements the producer half of the guide share hosting contract
 * (`adr/implementation/guide-share-hosting.md`, §1, §2, §4, §7).
 *
 * Two modes, both storing one text body per guide:
 *
 *   encrypted (default)  `encrypt(await compress(snapshot))` — the same
 *                        deflate + AES-256-GCM pipeline plan share links use;
 *                        the key never leaves this process except inside the
 *                        URL fragment (`#key=…`), so the host cannot read the
 *                        code.
 *   plain                the snapshot JSON, so the host can render link
 *                        previews (`--public` / "allow link previews").
 *
 * The viewer build this Plannotator version pins into exports (the checked-in
 * manifest, minus `baseUrl` — the host always uses its own `/v1/`) travels
 * with the upload so the hosted page renders with the same viewer a download
 * would. Runtime-agnostic: global `fetch`, `CompressionStream` and
 * `crypto.subtle` exist in Bun and Node alike, and `fetch` is injectable for
 * tests. Vendored to Pi like `guide-review.ts`.
 */
import { compress } from "@plannotator/shared/compress";
import { encrypt } from "@plannotator/shared/crypto";
import { GUIDE_SHARE_KEY_PARAM, type GuideSnapshot, type GuideViewerAssets } from "@plannotator/shared/guide-format";

export type GuideShareMode = "encrypted" | "plain";

/** The viewer pin sent with an upload: the manifest without `baseUrl` (contract §2). */
export type GuideShareViewer = Omit<GuideViewerAssets, "baseUrl">;

export interface ShareGuideOptions {
  /** Guide host base URL without a trailing slash, e.g. `https://guides.show` (see `resolveGuideShareUrl`). */
  readonly serviceUrl: string;
  readonly mode: GuideShareMode;
  /** Lifetime in seconds; absent = the link never expires. */
  readonly ttlSeconds?: number;
  readonly viewer: GuideShareViewer;
  /** Optional Bearer token sent on `POST /api/g` for authenticated self-hosts. */
  readonly uploadToken?: string;
  /** Reject HTTP redirects instead of following them (prevents token/body leakage). */
  readonly rejectRedirects?: boolean;
  /** Verify the returned `url` stays on `serviceUrl`'s origin with `/g/<22-char-id>`. */
  readonly validateResponseOrigin?: boolean;
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

export interface ShareGuideResult {
  readonly id: string;
  /** Share URL; carries `#key=…` for encrypted shares. */
  readonly url: string;
  /** Returned once by the host. Needed to remove the link later. */
  readonly deleteToken: string;
  /** ISO timestamp, absent when the link never expires. */
  readonly expiresAt?: string;
  /** Size of the stored body (ciphertext or JSON) in bytes. */
  readonly bytes: number;
}

/**
 * Anything that stops a share from being created or removed: the host being
 * unreachable (no `status`), or an HTTP error the host answered with
 * (`status` set; `message` carries the host's reason when it sent one).
 */
export class GuideShareError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "GuideShareError";
    if (status !== undefined) this.status = status;
  }
}

/** Reachable host, HTTP error → a message the CLI and the UI can show as-is. */
async function describeHttpError(res: Response, verb: string): Promise<GuideShareError> {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    // Not JSON (a proxy page, an empty body): fall through to the status text.
  }
  const hostMessage = typeof body.error === "string" ? body.error : undefined;
  if (res.status === 413) {
    const max = typeof body.maxBytes === "number" ? ` (limit ${(body.maxBytes / (1024 * 1024)).toFixed(0)} MB)` : "";
    return new GuideShareError(`Guide is too large for the share service${max}. Download the portable file instead.`, 413);
  }
  const detail = hostMessage
    ? typeof body.path === "string" && typeof body.message === "string"
      ? `${hostMessage} (${body.path}: ${body.message})`
      : hostMessage
    : res.statusText || `HTTP ${res.status}`;
  return new GuideShareError(`Could not ${verb} the guide: ${detail}`, res.status);
}

/**
 * Upper bound on one round trip to the guide host. Uploads carry the whole
 * (compressed) guide, so this is generous; it exists so a blackholing proxy or
 * an offline machine turns into a clear error rather than a hung request —
 * `DELETE /api/guides/:id` awaits the unshare before the local delete.
 */
export const GUIDE_SHARE_REQUEST_TIMEOUT_MS = 60_000;
export const GUIDE_VIEWER_PIN_TIMEOUT_MS = 15_000;

const SHARED_GUIDE_PATH_PATTERN = /^\/g\/[A-Za-z0-9_-]{22}$/;

async function callService(
  doFetch: typeof fetch,
  serviceUrl: string,
  path: string,
  init: RequestInit,
  verb: string,
  rejectRedirects = false,
): Promise<Response> {
  const target = `${serviceUrl}${path}`;
  try {
    const res = await doFetch(target, {
      ...init,
      ...(rejectRedirects ? { redirect: "error" as const } : {}),
      signal: init.signal ?? AbortSignal.timeout(GUIDE_SHARE_REQUEST_TIMEOUT_MS),
    });
    if (rejectRedirects && res.status >= 300 && res.status < 400) {
      throw new GuideShareError(`Could not ${verb} the guide: share service returned unexpected redirect (HTTP ${res.status})`, res.status);
    }
    return res;
  } catch (e) {
    if (e instanceof GuideShareError) throw e;
    const reason = e instanceof Error ? (e.name === "TimeoutError" ? `no response within ${GUIDE_SHARE_REQUEST_TIMEOUT_MS / 1000}s` : e.message) : String(e);
    throw new GuideShareError(`Guide share service unreachable at ${serviceUrl} (${reason})`);
  }
}

/**
 * Pre-flight verify that the pinned viewer entry JS and CSS are already
 * published under `<serviceOrigin>/v1/` before uploading a guide. Uses
 * `redirect: "manual"` and requires exact HTTP 200 so a missing asset or
 * redirect fails before any upload occurs.
 */
export async function verifyGuideViewerPin(
  serviceOrigin: string,
  viewer: GuideShareViewer,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  const base = serviceOrigin.replace(/\/+$/, "");
  for (const rel of [viewer.js, viewer.css]) {
    const assetUrl = `${base}/v1/${rel}`;
    let res: Response;
    try {
      res = await doFetch(assetUrl, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(GUIDE_VIEWER_PIN_TIMEOUT_MS),
      });
    } catch (e) {
      const reason = e instanceof Error ? (e.name === "TimeoutError" ? `no response within ${GUIDE_VIEWER_PIN_TIMEOUT_MS / 1000}s` : e.message) : String(e);
      throw new GuideShareError(
        `Viewer asset pre-flight check failed for ${assetUrl} (${reason}). Publish the current viewer pin first: bun run build:viewer-pin && bun run --cwd apps/guides-show deploy:viewer -- --bucket "$GUIDES_VIEWER_BUCKET"`,
      );
    }
    if (res.status !== 200) {
      throw new GuideShareError(
        `Viewer asset ${assetUrl} returned HTTP ${res.status} (expected 200). Publish the current viewer pin before sharing: bun run build:viewer-pin && bun run --cwd apps/guides-show deploy:viewer -- --bucket "$GUIDES_VIEWER_BUCKET"`,
        res.status,
      );
    }
  }
}

/** UTF-8 byte length without relying on Node's Buffer (works in every producer runtime). */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Upload a guide snapshot. Encrypted by default: the host stores ciphertext,
 * the returned `url` carries the key in its fragment. Throws `GuideShareError`
 * on any failure — never returns a half result.
 */
export async function shareGuide(snapshot: GuideSnapshot, opts: ShareGuideOptions): Promise<ShareGuideResult> {
  const doFetch = opts.fetch ?? fetch;
  let data: string;
  let key: string | undefined;
  if (opts.mode === "encrypted") {
    const compressed = await compress(snapshot);
    const encrypted = await encrypt(compressed);
    data = encrypted.ciphertext;
    key = encrypted.key;
  } else {
    data = JSON.stringify(snapshot);
  }
  const body = {
    mode: opts.mode,
    data,
    viewer: opts.viewer,
    ...(opts.ttlSeconds !== undefined ? { ttlSeconds: opts.ttlSeconds } : {}),
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(opts.uploadToken ? { Authorization: `Bearer ${opts.uploadToken}` } : {}),
  };
  if (opts.uploadToken) {
    let targetUrl: URL;
    try {
      targetUrl = new URL(opts.serviceUrl);
    } catch {
      throw new GuideShareError("Could not share the guide: invalid share service URL");
    }
    const host = targetUrl.hostname.toLowerCase().replace(/\.+$/, "");
    const isUpstream = host === "guides.show" || host.endsWith(".guides.show");
    const isLoopbackHttp =
      targetUrl.protocol === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "[::1]");
    if (isUpstream || (targetUrl.protocol !== "https:" && !isLoopbackHttp)) {
      throw new GuideShareError(
        "Could not share the guide: upload tokens require an https:// (or loopback http://) non-upstream host",
      );
    }
  }
  const rejectRedirects = opts.rejectRedirects === true || Boolean(opts.uploadToken);
  const res = await callService(
    doFetch,
    opts.serviceUrl,
    "/api/g",
    { method: "POST", headers, body: JSON.stringify(body) },
    "share",
    rejectRedirects,
  );
  if (opts.validateResponseOrigin ? res.status !== 201 : res.status !== 201 && res.status !== 200) {
    throw await describeHttpError(res, "share");
  }
  let rawCreated: unknown;
  try {
    rawCreated = await res.json();
  } catch {
    throw new GuideShareError("Could not share the guide: the share service returned an unreadable response", res.status);
  }
  if (!rawCreated || typeof rawCreated !== "object" || Array.isArray(rawCreated)) {
    throw new GuideShareError("Could not share the guide: the share service returned an invalid response object", res.status);
  }
  const created = rawCreated as Record<string, unknown>;
  if (
    typeof created.id !== "string" ||
    created.id.trim().length === 0 ||
    typeof created.url !== "string" ||
    created.url.trim().length === 0 ||
    typeof created.deleteToken !== "string" ||
    created.deleteToken.trim().length === 0
  ) {
    throw new GuideShareError("Could not share the guide: the share service returned an incomplete response", res.status);
  }
  if (opts.validateResponseOrigin) {
    let expectedOrigin: string;
    try {
      expectedOrigin = new URL(opts.serviceUrl).origin;
    } catch {
      throw new GuideShareError("Could not share the guide: invalid share service URL", res.status);
    }
    const expectedUrl = `${expectedOrigin}/g/${created.id}`;
    if (!SHARED_GUIDE_PATH_PATTERN.test(`/g/${created.id}`) || created.url !== expectedUrl) {
      throw new GuideShareError(
        `Could not share the guide: share URL ${created.url} does not match expected canonical ${expectedUrl}`,
        res.status,
      );
    }
    // Bearer token must be printable ASCII with no whitespace or control chars (newlines break HTTP headers).
    if (!/^[\x21-\x7e]+$/.test(created.deleteToken)) {
      throw new GuideShareError("Could not share the guide: the share service returned an unusable delete token", res.status);
    }
  }
  const url = key ? `${created.url}#${GUIDE_SHARE_KEY_PARAM}=${key}` : created.url;
  return {
    id: created.id,
    url,
    deleteToken: created.deleteToken,
    ...(typeof created.expiresAt === "string" ? { expiresAt: created.expiresAt } : {}),
    bytes: utf8Bytes(data),
  };
}

export interface UnshareGuideOptions {
  readonly serviceUrl: string;
  readonly rejectRedirects?: boolean;
  readonly fetch?: typeof fetch;
}

/**
 * Remove a shared guide with its delete token. Resolves on `204`; throws
 * `GuideShareError` with `status` 404 when the host no longer has it (already
 * removed or expired), 401 when the token is wrong, or without a status when
 * the host is unreachable.
 */
export async function unshareGuide(id: string, deleteToken: string, opts: UnshareGuideOptions): Promise<void> {
  const doFetch = opts.fetch ?? fetch;
  const res = await callService(
    doFetch,
    opts.serviceUrl,
    `/api/g/${encodeURIComponent(id)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${deleteToken}` } },
    "remove",
    opts.rejectRedirects === true,
  );
  if (res.status === 204 || res.status === 200) return;
  if (res.status === 404) throw new GuideShareError("No shared guide with that id (already removed or expired)", 404);
  if (res.status === 401) throw new GuideShareError("The share service rejected the delete token", 401);
  throw await describeHttpError(res, "remove");
}

/**
 * Remove a saved guide's link right before the guide itself is deleted — the
 * envelope is the only copy of the delete token, so this is the last chance.
 * Best effort: a host that already forgot the link is fine, and any other
 * failure is logged with the manual `unshare` command instead of blocking
 * the delete.
 */
export async function unshareBeforeDelete(
  share: { id: string; url: string; deleteToken: string; serviceUrl: string } | undefined,
  doFetchOrOpts?: typeof fetch | { fetch?: typeof fetch; rejectRedirects?: boolean },
): Promise<void> {
  if (!share) return;
  const doFetch = typeof doFetchOrOpts === "function" ? doFetchOrOpts : doFetchOrOpts?.fetch;
  const rejectRedirects = typeof doFetchOrOpts === "function" ? true : (doFetchOrOpts?.rejectRedirects ?? true);
  try {
    await unshareGuide(share.id, share.deleteToken, {
      serviceUrl: share.serviceUrl,
      rejectRedirects,
      fetch: doFetch,
    });
  } catch (e) {
    if (e instanceof GuideShareError && e.status === 404) return;
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`[guide] Could not remove the share link ${share.url} (${reason}). Remove it with: plannotator guide unshare ${share.id} --token ${share.deleteToken}`);
  }
}
