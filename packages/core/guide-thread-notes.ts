/**
 * Snapshot v6 thread notes — allowlisted, browser-safe representation of agent
 * `:::note` blocks attached to a shared Guided Review snapshot.
 *
 * Strictly zero-inbox-dependency (imports only `./guide-notes`) so `@plannotator/core`
 * and the vendored Pi extension stay free of Inbox internals. Private fields such
 * as the human's `"you asked..."` prompt (`asked`), message IDs (`message`), and
 * timestamps (`at`) are intentionally omitted from this contract and rejected by
 * `readSharedThreadNotes`.
 */

import { INBOX_NOTE_TEXT_MAX, type InboxNoteSide } from "./guide-notes";

/** Structural sanity cap bounding parser work (not an editorial limit). */
export const MAX_GUIDE_THREAD_NOTES = 50_000;

/** Relocation metadata when the target lines changed after the note's original review round. */
export interface SharedThreadNoteStale {
  /** 1-based review round number the note was originally drawn on. */
  readonly round: number;
  /** Original `[lineStart, lineEnd]` range on that earlier round. */
  readonly lines: readonly [number, number];
}

/** One allowlisted agent `:::note` carried by a version-6 Guided Review snapshot. */
export interface SharedThreadNote {
  readonly file: string;
  readonly side: InboxNoteSide;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly text: string;
  readonly agent: string;
  readonly stale?: SharedThreadNoteStale;
}

const ALLOWED_KEYS = new Set(["file", "side", "lineStart", "lineEnd", "text", "agent", "stale"]);
const ALLOWED_STALE_KEYS = new Set(["round", "lines"]);

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Strictly validate an unknown `threadNotes` array from a version-6 snapshot.
 * Never throws; returns parsed notes and any schema problems. Does not check
 * single-hunk containment because relocated/stale cross-round notes legitimately
 * anchor onto visible diff lines outside their original single hunk.
 */
export function readSharedThreadNotes(
  input: unknown,
  path: string,
): { notes: SharedThreadNote[]; problems: string[] } {
  if (!Array.isArray(input)) {
    return { notes: [], problems: [`${path} must be an array.`] };
  }
  if (input.length > MAX_GUIDE_THREAD_NOTES) {
    return { notes: [], problems: [`${path} has ${input.length} notes; at most ${MAX_GUIDE_THREAD_NOTES} are allowed.`] };
  }

  const notes: SharedThreadNote[] = [];
  const problems: string[] = [];

  input.forEach((item, i) => {
    const at = `${path}[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      problems.push(`${at} must be an object.`);
      return;
    }
    const raw = item as Record<string, unknown>;
    const unknown = Object.keys(raw).filter((k) => !ALLOWED_KEYS.has(k));
    if (unknown.length > 0) {
      problems.push(`${at} has unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}.`);
      return;
    }

    const file = typeof raw.file === "string" ? raw.file : "";
    if (file.trim().length === 0 || file.includes("\0")) {
      problems.push(`${at}.file must be a non-empty file path.`);
      return;
    }

    if (raw.side !== "new" && raw.side !== "old") {
      problems.push(`${at}.side must be "new" or "old".`);
      return;
    }

    if (!isPositiveInt(raw.lineStart)) {
      problems.push(`${at}.lineStart must be a positive integer.`);
      return;
    }
    if (!isPositiveInt(raw.lineEnd)) {
      problems.push(`${at}.lineEnd must be a positive integer.`);
      return;
    }
    if (raw.lineEnd < raw.lineStart) {
      problems.push(`${at}.lineEnd (${raw.lineEnd}) is before lineStart (${raw.lineStart}).`);
      return;
    }

    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (!text) {
      problems.push(`${at}.text must be non-empty.`);
      return;
    }
    if (text.length > INBOX_NOTE_TEXT_MAX) {
      problems.push(`${at}.text is ${text.length} characters; keep it to ${INBOX_NOTE_TEXT_MAX}.`);
      return;
    }

    const agent = typeof raw.agent === "string" ? raw.agent.trim() : "";
    if (!agent) {
      problems.push(`${at}.agent must be non-empty.`);
      return;
    }

    let stale: SharedThreadNoteStale | undefined;
    if (raw.stale !== undefined) {
      if (!raw.stale || typeof raw.stale !== "object" || Array.isArray(raw.stale)) {
        problems.push(`${at}.stale must be an object.`);
        return;
      }
      const rawStale = raw.stale as Record<string, unknown>;
      const unknownStale = Object.keys(rawStale).filter((k) => !ALLOWED_STALE_KEYS.has(k));
      if (unknownStale.length > 0) {
        problems.push(`${at}.stale has unknown field${unknownStale.length === 1 ? "" : "s"}: ${unknownStale.join(", ")}.`);
        return;
      }
      if (!isPositiveInt(rawStale.round)) {
        problems.push(`${at}.stale.round must be a positive integer.`);
        return;
      }
      if (
        !Array.isArray(rawStale.lines) ||
        rawStale.lines.length !== 2 ||
        !isPositiveInt(rawStale.lines[0]) ||
        !isPositiveInt(rawStale.lines[1]) ||
        rawStale.lines[1] < rawStale.lines[0]
      ) {
        problems.push(`${at}.stale.lines must be a [lineStart, lineEnd] tuple of positive integers.`);
        return;
      }
      stale = {
        round: rawStale.round,
        lines: [rawStale.lines[0], rawStale.lines[1]],
      };
    }

    notes.push({
      file,
      side: raw.side,
      lineStart: raw.lineStart,
      lineEnd: raw.lineEnd,
      text,
      agent,
      ...(stale ? { stale } : {}),
    });
  });

  return { notes, problems };
}
