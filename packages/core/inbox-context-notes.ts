/**
 * Context notes in the Inbox's code review (issue #2588, approval
 * "inbox-context-notes"): an agent's words pinned to lines of a review's diff.
 * A note is never the person's comment: it is not an annotation, so it never
 * reaches the comments panel, the count, the draft, the verdict or a post.
 *
 * Three writers put notes there, each through a channel it already has:
 * - the guided review's author: optional `notes` on a diff reference of its
 *   guide (`GuideDiffNote`, snapshot version 4; `checkGuideNotes`);
 * - risk ranking: the places a high-risk judgment names (`InboxPullRiskPlace`);
 * - the review's thread agent: a `:::note path#L…` block in a message it
 *   sends (`inboxNoteBlocks`).
 * This file holds the `:::note` parse; the guide author's notes and their checks live
 * in `guide-notes.ts` (re-exported here).
 */

import { diffHunkLines, isLineRangeInPatch } from "./diff-files";
import { INBOX_NOTE_TEXT_MAX, type InboxNoteSide } from "./guide-notes";
import { isAgentAuthor, isPersonAuthor } from "./inbox-author";
import { replyWords } from "./inbox-folding";
import { anchorLines, shiftLines } from "./line-anchor";
import { parseShapeCodeTarget } from "./shape";

export * from "./guide-notes";

/** One `:::note` block of a message, as the thread agent wrote it. */
export interface InboxNoteBlock {
  file: string;
  side: InboxNoteSide;
  lineStart: number;
  lineEnd: number;
  text: string;
  /** The block's first and last line in the body (0-based, the `:::note` line and the `:::` line). */
  from: number;
  to: number;
}

/** A `:::note` opening line: the anchor is a code place (`path#L42`, `path#L42-L48`), ` old` after it for removed lines. */
const NOTE_OPEN = /^:::note[ \t]+(\S.*?)[ \t]*$/;

/** Reads a `:::note` anchor: `src/a.ts#L42-L48 old`. Null when it is none. */
export function parseInboxNoteAnchor(anchor: string): { file: string; side: InboxNoteSide; lineStart: number; lineEnd: number } | null {
  const m = /^(.*?)(?:[ \t]+(old|new))?$/.exec(anchor.trim());
  if (!m || !/#L\d/.test(m[1]!)) return null;
  const target = parseShapeCodeTarget(m[1]);
  if (!target) return null;
  return { file: target.path, side: m[2] === "old" ? "old" : "new", lineStart: target.line, lineEnd: target.lineEnd ?? target.line };
}

/**
 * The `:::note path#L…` blocks of a message body, in order. A block runs to
 * the next line that is `:::` alone; one never closed, one inside a code
 * fence, one whose anchor is not a file and lines, or one with no words is
 * not a note (it stays the text it was). Nothing is stored: the window reads
 * the notes off the message each time.
 */
export function inboxNoteBlocks(body: string | null | undefined): InboxNoteBlock[] {
  if (typeof body !== "string" || !body.includes(":::note")) return [];
  const lines = body.split("\n");
  const out: InboxNoteBlock[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, "");
    const fenceMark = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMark) {
      if (fence === null) fence = fenceMark[1]![0]!.repeat(fenceMark[1]!.length);
      else if (fenceMark[1]!.startsWith(fence)) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const open = NOTE_OPEN.exec(line.trim());
    if (!open) continue;
    const anchor = parseInboxNoteAnchor(open[1]!);
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j]!.trim() === ":::") {
        close = j;
        break;
      }
    }
    if (close < 0) break;
    const text = lines.slice(i + 1, close).join("\n").trim();
    if (anchor && text) out.push({ ...anchor, text: text.length > INBOX_NOTE_TEXT_MAX ? `${text.slice(0, INBOX_NOTE_TEXT_MAX - 1).trimEnd()}…` : text, from: i, to: close });
    i = close;
  }
  return out;
}

/** A file of a review, as the diff draws it. */
export interface InboxNoteFile {
  path: string;
  patch: string;
}

/** The parts of a thread message that `projectInboxThreadNotes` reads. */
export interface InboxNoteMessage {
  id: string;
  created_at?: string;
  body?: string;
  reply_to?: string | null;
  author?: { kind?: string | null; name?: string | null; host?: string | null } | null;
  guide?: { review?: true } | null;
}

/** One projected thread `:::note` (used by both Inbox UI and v6 share export). */
export interface ProjectedInboxThreadNote {
  id: string;
  writer: "thread";
  file: string;
  side: InboxNoteSide;
  lineStart: number;
  lineEnd: number;
  text: string;
  agent: string;
  message: string;
  at?: string;
  asked?: string;
  stale?: { round: number; lines: [number, number] };
}

/** A file's lines on one side as the patch shows them (`new`: context and additions; `old`: context and removals). */
export function sideLines(patch: string, side: InboxNoteSide): Map<number, string> {
  const out = new Map<number, string>();
  for (const hunk of diffHunkLines(patch) ?? []) {
    for (const line of hunk.lines) {
      if (side === "new" && line.kind !== "del") out.set(line.newLine, line.text);
      if (side === "old" && line.kind !== "add") out.set(line.oldLine, line.text);
    }
  }
  return out;
}

function inDiffFiles(files: readonly InboxNoteFile[], file: string, side: InboxNoteSide, start: number, end: number): boolean {
  const patch = files.find((f) => f.path === file)?.patch;
  return patch !== undefined && isLineRangeInPatch(patch, start, end, side);
}

/** The first words of what the person said, one line, for "you asked “…”". */
function firstAskedWords(body: string | undefined, max = 60): string | undefined {
  const line = (body ?? "").split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#") && !l.startsWith(":::") && !l.startsWith("```"));
  if (!line) return undefined;
  const chars = Array.from(line.replace(/\s+/g, " "));
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : chars.join("");
}

/**
 * The review a message's notes count their lines in: the newest review at or before message `through`. Not found,
 * or before any review: the newest review the thread had at `at`. Null with neither.
 */
export function reviewDrawnOn(
  through: string | null | undefined,
  messages: readonly { id: string; created_at?: string; guide?: { review?: unknown } | null }[],
  at?: string,
): string | null {
  for (let i = through ? messages.findIndex((message) => message.id === through) : -1; i >= 0; i -= 1) {
    if (messages[i]!.guide?.review) return messages[i]!.id;
  }
  const stored = at ? Date.parse(at) : NaN;
  const before = messages.filter((message) => message.guide?.review && message.created_at && Date.parse(message.created_at) <= stored);
  return before.at(-1)?.id ?? null;
}

/**
 * Unique earlier review message IDs referenced by agent `:::note` blocks that
 * must be fetched to relocate/shift notes onto `reviewId`, paired with the
 * count of `:::note` blocks drawn on each earlier review.
 */
export function earlierThreadNoteReviews(
  messages: readonly InboxNoteMessage[],
  reviewId: string,
): Array<{ reviewId: string; noteCount: number }> {
  const targetAt = messages.findIndex((m) => m.id === reviewId);
  if (targetAt < 0) return [];
  const counts = new Map<string, number>();
  for (const message of messages) {
    if (!isAgentAuthor(message.author)) continue;
    const blocks = inboxNoteBlocks(message.body);
    if (blocks.length === 0) continue;
    const drawnOn = reviewDrawnOn(message.id, messages, message.created_at);
    if (!drawnOn || drawnOn === reviewId) continue;
    const drawnAt = messages.findIndex((m) => m.id === drawnOn);
    if (drawnAt < 0 || drawnAt >= targetAt) continue;
    counts.set(drawnOn, (counts.get(drawnOn) ?? 0) + blocks.length);
  }
  return [...counts.entries()].map(([id, noteCount]) => ({ reviewId: id, noteCount }));
}

/**
 * Project every agent `:::note` block onto review `reviewId` (on-round notes
 * via `isLineRangeInPatch`; earlier-round notes relocated via `anchorLines` or
 * marked stale via `shiftLines`; later-round notes excluded).
 */
export function projectInboxThreadNotes<M extends InboxNoteMessage>(input: {
  messages: readonly M[];
  reviewId: string;
  files: readonly InboxNoteFile[];
  agent: (message: M) => string;
  round: (reviewId: string) => number;
  earlier: (reviewId: string) => readonly InboxNoteFile[] | undefined;
}): ProjectedInboxThreadNote[] {
  const { messages, reviewId, files } = input;
  const at = messages.findIndex((m) => m.id === reviewId);
  if (at < 0) return [];
  const out: ProjectedInboxThreadNote[] = [];
  for (const message of messages) {
    if (!isAgentAuthor(message.author)) continue;
    const blocks = inboxNoteBlocks(message.body);
    if (blocks.length === 0) continue;
    const drawnOn = reviewDrawnOn(message.id, messages, message.created_at);
    if (!drawnOn) continue;
    const drawnAt = messages.findIndex((m) => m.id === drawnOn);
    if (drawnAt < 0 || drawnAt > at) continue;
    const asked = message.reply_to ? messages.find((m) => m.id === message.reply_to && isPersonAuthor(m.author)) : undefined;
    const askedWords = asked ? firstAskedWords(replyWords(asked.body ?? "")) : undefined;
    blocks.forEach((block, k) => {
      const base: ProjectedInboxThreadNote = {
        id: `t-${message.id}-${k}`,
        writer: "thread",
        file: block.file,
        side: block.side,
        lineStart: block.lineStart,
        lineEnd: block.lineEnd,
        text: block.text,
        agent: input.agent(message),
        message: message.id,
        ...(message.created_at ? { at: message.created_at } : {}),
        ...(askedWords ? { asked: askedWords } : {}),
      };
      if (drawnOn === reviewId) {
        if (inDiffFiles(files, block.file, block.side, block.lineStart, block.lineEnd)) out.push(base);
        return;
      }
      const earlierFiles = input.earlier(drawnOn);
      if (!earlierFiles) return;
      const before = earlierFiles.find((f) => f.path === block.file);
      const now = files.find((f) => f.path === block.file);
      if (!before || !now) return;
      const was = sideLines(before.patch, block.side);
      const is = sideLines(now.patch, block.side);
      const lines: [number, number] = [block.lineStart, block.lineEnd];
      const same = anchorLines(lines, was, is);
      if (same) {
        out.push({ ...base, lineStart: same[0], lineEnd: same[1] });
        return;
      }
      const shifted = shiftLines(lines, was, is);
      if (shifted) out.push({ ...base, lineStart: shifted[0], lineEnd: shifted[1], stale: { round: input.round(drawnOn), lines } });
    });
  }
  return out;
}
