/**
 * Inbox-to-Self-Host Guided Review loader & sanitizer.
 *
 * Reads the exact Guided Review snapshot and its thread via the running Inbox's
 * HTTP routes (`InboxGuideRouteFetch` — never opening `InboxStore` directly from
 * a second process), supports linked machines (`/api/inbox/m/<machine>/...`),
 * verifies thread/message/raw-snapshot SHA-256 identity unconditionally, fetches
 * earlier-round review snapshots for cross-round `:::note` relocation, projects
 * allowlisted snapshot v6 `SharedThreadNote[]` (`asked`/`at`/`message` stripped),
 * and strips `generator.customInstructions` before encryption/upload.
 */

import { createHash } from "node:crypto";
import { parseDiffToFiles } from "@plannotator/core/diff-files";
import {
  buildGuideSnapshot,
  parseGuideSnapshot,
  type GuideSnapshot,
  type GuideSnapshotGenerator,
} from "@plannotator/core/guide-format";
import type { SharedThreadNote } from "@plannotator/core/guide-thread-notes";
import type { InboxNoteFile, InboxNoteMessage } from "@plannotator/core/inbox-context-notes";
import { inboxReviewRound } from "@plannotator/core/inbox-review";
import { earlierThreadNoteReviews, exportSharedThreadNotes } from "@plannotator/shared/inbox/guide-thread-notes-export";

/** Thin HTTP route fetcher injected from the CLI entrypoint (matches `InboxRouteFetch`). */
export type InboxGuideRouteFetch = (path: string, init?: { method?: string; body?: string }) => Promise<Response>;

const ID_PATTERN = /^[A-Za-z0-9_]+$/;
const MACHINE_ID_PATTERN = /^ibx_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Extract the exact raw JSON value text for a top-level property `key` in a
 * JSON object string, preserving original bytes/whitespace/key-order so its
 * SHA-256 can be verified verbatim against `message.guide.sha256`.
 */
export function extractRawJsonObjectProperty(rawJson: string, key: string): string | null {
  const n = rawJson.length;
  let i = 0;

  const skipWs = () => {
    while (i < n && (rawJson[i] === " " || rawJson[i] === "\t" || rawJson[i] === "\n" || rawJson[i] === "\r")) i++;
  };

  const readStringEnd = (): number => {
    // Assumes rawJson[i] === '"'
    let p = i + 1;
    while (p < n) {
      const ch = rawJson[p];
      if (ch === "\\") {
        p += 2;
        continue;
      }
      if (ch === '"') return p + 1;
      p++;
    }
    return -1;
  };

  const readValueEnd = (): number => {
    skipWs();
    if (i >= n) return -1;
    const ch = rawJson[i];
    if (ch === '"') return readStringEnd();
    if (ch === "{" || ch === "[") {
      let depth = 0;
      let p = i;
      while (p < n) {
        const c = rawJson[p];
        if (c === '"') {
          i = p;
          const end = readStringEnd();
          if (end < 0) return -1;
          p = end;
          continue;
        }
        if (c === "{" || c === "[") depth++;
        else if (c === "}" || c === "]") {
          depth--;
          if (depth === 0) return p + 1;
        }
        p++;
      }
      return -1;
    }
    // Primitive (number, true, false, null)
    let p = i;
    while (p < n && rawJson[p] !== "," && rawJson[p] !== "}" && rawJson[p] !== "]" && !/\s/.test(rawJson[p]!)) p++;
    return p > i ? p : -1;
  };

  skipWs();
  if (rawJson[i] !== "{") return null;
  i++;

  let matched: string | null = null;
  const seenKeys = new Set<string>();
  while (i < n) {
    skipWs();
    if (rawJson[i] === "}") return matched;
    if (rawJson[i] !== '"') return null;
    const keyEnd = readStringEnd();
    if (keyEnd < 0) return null;
    let parsedKey: string;
    try {
      parsedKey = JSON.parse(rawJson.slice(i, keyEnd)) as string;
    } catch {
      return null;
    }
    if (seenKeys.has(parsedKey)) return null;
    seenKeys.add(parsedKey);
    i = keyEnd;
    skipWs();
    if (rawJson[i] !== ":") return null;
    i++;
    skipWs();
    const valStart = i;
    const valEnd = readValueEnd();
    if (valEnd < 0) return null;
    if (parsedKey === key) {
      matched = rawJson.slice(valStart, valEnd);
    }
    i = valEnd;
    skipWs();
    if (rawJson[i] === ",") {
      i++;
      continue;
    }
    if (rawJson[i] === "}") return matched;
    return null;
  }
  return null;
}

function sha256Utf8Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Sanitize a GuideSnapshot for outbound self-host sharing:
 * - strips `generator.customInstructions` (never leak private standing instructions),
 * - attaches allowlisted `threadNotes` (emitting v6 only when non-empty; keeping
 *   v1–v5 unchanged otherwise),
 * - re-validates through strict `parseGuideSnapshot`.
 */
export function sanitizeGuideSnapshotForShare(
  snapshot: GuideSnapshot,
  threadNotes?: readonly SharedThreadNote[],
): { ok: true; snapshot: GuideSnapshot } | { ok: false; error: string } {
  let generator: GuideSnapshotGenerator | undefined;
  if (snapshot.generator) {
    const { customInstructions: _stripped, ...rest } = snapshot.generator;
    if (Object.keys(rest).length > 0) generator = rest;
  }
  const { reviewed, ...guideContent } = snapshot.guide;
  const built = buildGuideSnapshot({
    guide: guideContent,
    reviewed,
    review: {
      rawPatch: snapshot.review.rawPatch,
      gitRef: snapshot.review.gitRef,
      ...(snapshot.review.diffType !== undefined ? { diffType: snapshot.review.diffType } : {}),
      ...(snapshot.review.base !== undefined ? { base: snapshot.review.base } : {}),
      source: snapshot.source,
    },
    ...(generator ? { generator } : {}),
    ...(snapshot.theme ? { theme: snapshot.theme } : {}),
    ...(threadNotes && threadNotes.length > 0 ? { threadNotes } : {}),
    exportedAt: snapshot.exportedAt,
  });
  const parsed = parseGuideSnapshot(built);
  if (!parsed.ok) {
    return { ok: false, error: `Sanitized snapshot failed validation (${parsed.error.path}): ${parsed.error.message}` };
  }
  return { ok: true, snapshot: parsed.value };
}

interface InboxGuideRoutePayload {
  message_id?: unknown;
  thread_id?: unknown;
  guide?: { sha256?: unknown } | null;
  snapshot?: unknown;
  error?: unknown;
  code?: unknown;
}

interface InboxThreadRoutePayload {
  id?: unknown;
  thread_id?: unknown;
  messages?: unknown;
  thread?: { id?: unknown; thread_id?: unknown; messages?: unknown } | null;
  error?: unknown;
  code?: unknown;
}

interface ThreadMessageRecord extends InboxNoteMessage {
  guide?: { review?: true; sha256?: unknown } | null;
}

function describeInboxFailure(status: number, body: Record<string, unknown> | null, context: string): string {
  const code = typeof body?.code === "string" ? body.code : "";
  const msg = typeof body?.error === "string" ? body.error : "";
  if (status === 503 || code === "machine_offline") {
    return `${context}: linked machine is offline (${msg || "HTTP 503"}).`;
  }
  if (msg) return `${context}: ${msg} (HTTP ${status}).`;
  return `${context}: Inbox returned HTTP ${status}.`;
}

export type LoadInboxGuideShareResult =
  | { ok: true; snapshot: GuideSnapshot; warnings: string[]; threadId: string }
  | { ok: false; error: string };

/**
 * Load, verify, enrich with earlier-round `:::note` blocks, and sanitize an
 * Inbox Guided Review for self-host sharing.
 */
export async function loadInboxGuideSnapshotForShare(opts: {
  messageId: string;
  machine?: string;
  thread?: string;
  inboxFetch: InboxGuideRouteFetch;
}): Promise<LoadInboxGuideShareResult> {
  const { messageId, machine, thread, inboxFetch } = opts;
  if (!ID_PATTERN.test(messageId)) {
    return { ok: false, error: `Invalid --inbox-message id: ${JSON.stringify(messageId)}.` };
  }
  if (machine !== undefined && !MACHINE_ID_PATTERN.test(machine)) {
    return { ok: false, error: `Invalid --machine id: ${JSON.stringify(machine)} (expected ibx_...).` };
  }
  if (thread !== undefined && !ID_PATTERN.test(thread)) {
    return { ok: false, error: `Invalid --thread id: ${JSON.stringify(thread)}.` };
  }

  const prefix = machine ? `/api/inbox/m/${machine}` : "/api/inbox";
  const guidePath = `${prefix}/messages/${messageId}/guide`;

  let guideRes: Response;
  try {
    guideRes = await inboxFetch(guidePath);
  } catch (err) {
    return {
      ok: false,
      error: `Could not reach Plannotator Inbox for ${guidePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const rawGuideText = await guideRes.text();
  let guidePayload: InboxGuideRoutePayload | null = null;
  try {
    const parsed = JSON.parse(rawGuideText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      guidePayload = parsed as InboxGuideRoutePayload;
    }
  } catch {
    guidePayload = null;
  }
  if (guideRes.status !== 200 || !guidePayload) {
    return {
      ok: false,
      error: describeInboxFailure(guideRes.status, guidePayload as Record<string, unknown> | null, `Could not load Inbox guide ${messageId}`),
    };
  }

  if (guidePayload.message_id !== messageId) {
    return {
      ok: false,
      error: `Inbox guide response message_id mismatch: expected ${messageId}, got ${String(guidePayload.message_id)}. Nothing uploaded.`,
    };
  }
  const responseSha = typeof guidePayload.guide?.sha256 === "string" ? guidePayload.guide.sha256 : "";
  if (!responseSha) {
    return { ok: false, error: `Inbox guide response for ${messageId} did not include guide.sha256. Nothing uploaded.` };
  }

  // Unconditionally resolve & verify thread_id.
  const reportedThreadId =
    typeof guidePayload.thread_id === "string" && guidePayload.thread_id.trim().length > 0
      ? guidePayload.thread_id.trim()
      : null;
  if (reportedThreadId && thread && reportedThreadId !== thread) {
    return {
      ok: false,
      error: `--thread ${thread} contradicts the Inbox guide's thread_id (${reportedThreadId}). Nothing uploaded.`,
    };
  }
  let threadId = reportedThreadId ?? thread ?? null;
  if (!threadId) {
    // Older linked Inbox peers may omit thread_id on GET .../guide; check /messages/:id/thread?machines=1 first.
    let lookupRes: Response | null = null;
    try {
      lookupRes = await inboxFetch(`/api/inbox/messages/${messageId}/thread?machines=1`);
    } catch {
      lookupRes = null;
    }
    if (lookupRes && lookupRes.status === 200) {
      const lookupBody = (await lookupRes.json().catch(() => null)) as { thread_id?: unknown; machine?: unknown } | null;
      const foundThread = typeof lookupBody?.thread_id === "string" && lookupBody.thread_id.trim() ? lookupBody.thread_id.trim() : null;
      const foundMachine = typeof lookupBody?.machine === "string" && lookupBody.machine.trim() ? lookupBody.machine.trim() : null;
      if (foundThread) {
        if ((machine ?? null) !== foundMachine) {
          return {
            ok: false,
            error: `Message ${messageId} belongs to machine ${foundMachine ?? "local"}, not ${machine ?? "local"}. Nothing uploaded.`,
          };
        }
        threadId = foundThread;
      }
    }
    if (!threadId) {
      return {
        ok: false,
        error: machine
          ? `Linked machine ${machine} did not return thread_id; pass --thread <thread_id> or update that Inbox.`
          : `Could not resolve thread_id for message ${messageId}; pass --thread <thread_id>.`,
      };
    }
  }
  if (!ID_PATTERN.test(threadId)) {
    return {
      ok: false,
      error: `Inbox returned an invalid thread_id (${JSON.stringify(threadId)}) for message ${messageId}. Nothing uploaded.`,
    };
  }

  // Always fetch the thread and verify the exact message and guide.sha256.
  const threadPath = `${prefix}/threads/${threadId}`;
  let threadRes: Response;
  try {
    threadRes = await inboxFetch(threadPath);
  } catch (err) {
    return {
      ok: false,
      error: `Could not fetch Inbox thread ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const threadPayload = (await threadRes.json().catch(() => null)) as InboxThreadRoutePayload | null;
  const rawMessages = Array.isArray(threadPayload?.thread?.messages)
    ? threadPayload.thread.messages
    : Array.isArray(threadPayload?.messages)
      ? threadPayload.messages
      : null;
  if (threadRes.status !== 200 || !threadPayload || !rawMessages) {
    return {
      ok: false,
      error: describeInboxFailure(threadRes.status, threadPayload as Record<string, unknown> | null, `Could not load Inbox thread ${threadId}`),
    };
  }
  const returnedThreadId =
    typeof threadPayload.thread?.thread_id === "string"
      ? threadPayload.thread.thread_id
      : typeof threadPayload.thread?.id === "string"
        ? threadPayload.thread.id
        : typeof threadPayload.thread_id === "string"
          ? threadPayload.thread_id
          : typeof threadPayload.id === "string"
            ? threadPayload.id
            : null;
  if (returnedThreadId !== null && returnedThreadId !== threadId) {
    return {
      ok: false,
      error: `Inbox thread response id mismatch: expected ${threadId}, got ${returnedThreadId}. Nothing uploaded.`,
    };
  }

  const messages = rawMessages as ThreadMessageRecord[];
  const targetMsg = messages.find((m) => m && m.id === messageId);
  if (!targetMsg) {
    return {
      ok: false,
      error: `Message ${messageId} was not found in thread ${threadId}. Nothing uploaded.`,
    };
  }
  const threadGuideSha = typeof targetMsg.guide?.sha256 === "string" ? targetMsg.guide.sha256 : "";
  if (!threadGuideSha) {
    return {
      ok: false,
      error: `Message ${messageId} in thread ${threadId} has no guide.sha256 record. Nothing uploaded.`,
    };
  }
  if (responseSha !== threadGuideSha) {
    return {
      ok: false,
      error: `Snapshot hash mismatch for ${messageId}: guide route reported ${responseSha}, thread record has ${threadGuideSha}. Nothing uploaded.`,
    };
  }

  const rawSnapshotText = extractRawJsonObjectProperty(rawGuideText, "snapshot");
  if (!rawSnapshotText) {
    return {
      ok: false,
      error: `Inbox guide response for ${messageId} is missing a unique raw snapshot object. Nothing uploaded.`,
    };
  }
  const actualRawSha = sha256Utf8Hex(rawSnapshotText);
  if (actualRawSha !== threadGuideSha) {
    return {
      ok: false,
      error: `Snapshot content SHA-256 mismatch for ${messageId}: expected ${threadGuideSha}, got ${actualRawSha}. Nothing uploaded.`,
    };
  }

  // Parse the exact verified raw snapshot substring directly (`parseGuideSnapshot`, matching useGuideState.ts).
  let verifiedSnapshotObj: unknown;
  try {
    verifiedSnapshotObj = JSON.parse(rawSnapshotText);
  } catch {
    return {
      ok: false,
      error: `Verified snapshot JSON for ${messageId} could not be parsed. Nothing uploaded.`,
    };
  }
  const parsed = parseGuideSnapshot(verifiedSnapshotObj);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `Invalid Inbox guide snapshot (${parsed.error.path}): ${parsed.error.message}`,
    };
  }

  // Fetch earlier review snapshots referenced by :::note blocks for cross-round relocation.
  const files: InboxNoteFile[] = parseDiffToFiles(parsed.value.review.rawPatch).map((f) => ({
    path: f.path,
    patch: f.patch,
  }));
  const earlierRefs = earlierThreadNoteReviews(messages, messageId);
  const earlierFiles = new Map<string, InboxNoteFile[]>();
  const warnings: string[] = [];

  for (const { reviewId: earlierId, noteCount } of earlierRefs) {
    const roundNum = inboxReviewRound(messages, earlierId);
    if (!ID_PATTERN.test(earlierId)) {
      warnings.push(
        `Warning: earlier review id ${JSON.stringify(earlierId)} (round ${roundNum}) is invalid; ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
      );
      continue;
    }
    const earlierMsg = messages.find((m) => m && m.id === earlierId);
    const expectedEarlierSha = typeof earlierMsg?.guide?.sha256 === "string" ? earlierMsg.guide.sha256 : "";
    const earlierPath = `${prefix}/messages/${earlierId}/guide`;
    try {
      const earlierRes = await inboxFetch(earlierPath);
      if (earlierRes.status !== 200) {
        warnings.push(
          `Warning: could not read earlier review ${earlierId} (round ${roundNum}, HTTP ${earlierRes.status}); ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
        );
        continue;
      }
      const earlierRawText = await earlierRes.text();
      let earlierJson: InboxGuideRoutePayload | null = null;
      try {
        const dec = JSON.parse(earlierRawText);
        if (dec && typeof dec === "object" && !Array.isArray(dec)) earlierJson = dec as InboxGuideRoutePayload;
      } catch {
        earlierJson = null;
      }
      if (!earlierJson || earlierJson.message_id !== earlierId) {
        warnings.push(
          `Warning: earlier review ${earlierId} (round ${roundNum}) returned a missing or mismatched message_id; ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
        );
        continue;
      }
      const earlierResponseSha = typeof earlierJson.guide?.sha256 === "string" ? earlierJson.guide.sha256 : "";
      if (!expectedEarlierSha) {
        warnings.push(
          `Warning: earlier review ${earlierId} (round ${roundNum}) has no guide.sha256 in the thread record; ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be verified and were omitted.`,
        );
        continue;
      }
      if (earlierResponseSha && earlierResponseSha !== expectedEarlierSha) {
        warnings.push(
          `Warning: earlier review ${earlierId} (round ${roundNum}) returned a mismatched guide.sha256; ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
        );
        continue;
      }
      const earlierRawSnapshot = extractRawJsonObjectProperty(earlierRawText, "snapshot");
      if (!earlierRawSnapshot) {
        warnings.push(
          `Warning: earlier review ${earlierId} (round ${roundNum}) returned an invalid snapshot payload; ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
        );
        continue;
      }
      if (sha256Utf8Hex(earlierRawSnapshot) !== expectedEarlierSha) {
        warnings.push(
          `Warning: earlier review ${earlierId} (round ${roundNum}) failed snapshot SHA-256 verification; ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
        );
        continue;
      }
      let earlierSnapshotObj: unknown;
      try {
        earlierSnapshotObj = JSON.parse(earlierRawSnapshot);
      } catch {
        earlierSnapshotObj = null;
      }
      const earlierParsed = earlierSnapshotObj ? parseGuideSnapshot(earlierSnapshotObj) : null;
      if (!earlierParsed || !earlierParsed.ok) {
        warnings.push(
          `Warning: earlier review ${earlierId} (round ${roundNum}) returned an unreadable snapshot; ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
        );
        continue;
      }
      earlierFiles.set(
        earlierId,
        parseDiffToFiles(earlierParsed.value.review.rawPatch).map((f) => ({ path: f.path, patch: f.patch })),
      );
    } catch {
      warnings.push(
        `Warning: could not fetch earlier review ${earlierId} (round ${roundNum}); ${noteCount} relocated :::note block${noteCount === 1 ? "" : "s"} from that round could not be included.`,
      );
    }
  }

  const sharedThreadNotes = exportSharedThreadNotes({
    messages,
    reviewId: messageId,
    files,
    earlier: (id) => earlierFiles.get(id),
  });

  const sanitized = sanitizeGuideSnapshotForShare(parsed.value, sharedThreadNotes);
  if (!sanitized.ok) {
    return { ok: false, error: sanitized.error };
  }

  return { ok: true, snapshot: sanitized.snapshot, warnings, threadId };
}
