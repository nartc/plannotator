/**
 * Bun/Inbox-only export helper that projects agent `:::note` blocks from an
 * Inbox thread onto a target review snapshot and strictly allowlists fields
 * into snapshot v6 `SharedThreadNote[]` (`asked`, `at`, `message` stripped).
 *
 * Not vendored to Pi (`packages/shared/inbox/` is Bun-only).
 */

import type { SharedThreadNote } from "@plannotator/core/guide-thread-notes";
import {
  earlierThreadNoteReviews,
  projectInboxThreadNotes,
  type InboxNoteFile,
  type InboxNoteMessage,
} from "@plannotator/core/inbox-context-notes";
import { inboxReviewRound } from "@plannotator/core/inbox-review";
import { inboxAgentName, type InboxAuthor } from "@plannotator/core/inbox-types";

export { earlierThreadNoteReviews };

function agentDisplayName(message: InboxNoteMessage): string {
  return inboxAgentName(message.author as InboxAuthor);
}

/**
 * Project agent `:::note` blocks onto `reviewId` and return strictly
 * allowlisted `SharedThreadNote[]` suitable for snapshot v6 serialization.
 * Strips private `asked`, `at`, and `message` fields.
 */
export function exportSharedThreadNotes(input: {
  messages: readonly InboxNoteMessage[];
  reviewId: string;
  files: readonly InboxNoteFile[];
  earlier: (reviewId: string) => readonly InboxNoteFile[] | undefined;
}): SharedThreadNote[] {
  const projected = projectInboxThreadNotes({
    messages: input.messages,
    reviewId: input.reviewId,
    files: input.files,
    agent: agentDisplayName,
    round: (id) => inboxReviewRound(input.messages, id),
    earlier: input.earlier,
  });
  return projected.map((note): SharedThreadNote => ({
    file: note.file,
    side: note.side,
    lineStart: note.lineStart,
    lineEnd: note.lineEnd,
    text: note.text,
    agent: note.agent,
    ...(note.stale ? { stale: { round: note.stale.round, lines: [note.stale.lines[0], note.stale.lines[1]] as [number, number] } } : {}),
  }));
}
