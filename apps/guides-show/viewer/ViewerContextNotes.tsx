/**
 * Lightweight inline context-note rows for the portable Guided Review viewer.
 *
 * Renders both v4/v5 `GuideDiffNote[]` (sections[].diffs[].notes) and v6
 * `threadNotes` through `AllFilesCodeView`'s `contextNotes` seam. Zero Inbox
 * React imports and zero Markdown/DOMPurify dependencies: all text renders as
 * plain escaped React text nodes.
 */

import React, { createContext, useCallback, useContext, useId, useMemo, useState, type ReactNode } from 'react';
import { isLineRangeInPatch, parseDiffToFiles } from '@plannotator/core/diff-files';
import type { GuideSnapshot } from '@plannotator/core/guide-format';
import { newSideLines, oldSideLines } from '@plannotator/core/line-anchor';
import type { GuideDiffRendererContext } from '@plannotator/guide-viewer';
import { engineLabel } from '@plannotator/guide-viewer/GuideViewer';
import type { ContextNoteAnchor } from '@plannotator/review-editor/utils/contextNoteAnchor';
import type { ReadOnlyDiffRendererExtraProps } from './ReadOnlyDiffRenderer';

const EMPTY_DIFF_RENDERER_PROPS: ReadOnlyDiffRendererExtraProps = {};

export interface ViewerContextNote {
  readonly id: string;
  readonly writer: 'guide' | 'thread';
  readonly file: string;
  readonly side: 'new' | 'old';
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly text: string;
  readonly label: string;
  readonly byLine?: string;
  readonly stale?: { readonly round: number; readonly lines: readonly [number, number] };
}

export interface BuiltViewerContextNotes {
  readonly notes: readonly ViewerContextNote[];
  readonly byId: ReadonlyMap<string, ViewerContextNote>;
  readonly anchorsByFile: ReadonlyMap<string, readonly ContextNoteAnchor[]>;
}

interface ViewerNotesApi {
  readonly byId: ReadonlyMap<string, ViewerContextNote>;
  readonly open: ReadonlySet<string>;
  readonly toggle: (id: string) => void;
}

const ViewerNotesContext = createContext<ViewerNotesApi | null>(null);

function rangeWord(lines: readonly [number, number]): string {
  return lines[0] === lines[1] ? `${lines[0]}` : `${lines[0]}–${lines[1]}`;
}

function staleText(stale: { readonly round: number; readonly lines: readonly [number, number] }): string {
  return `The code here changed after round ${stale.round} (lines ${rangeWord(stale.lines)}).`;
}

/**
 * Pure note indexer: extracts placeable v4/v5 `GuideDiffNote[]` and v6
 * `threadNotes` from a snapshot, skipping any anchor whose file or lines are
 * not present in the snapshot's rendered diff.
 */
export function buildViewerContextNotes(
  snapshot: GuideSnapshot,
  providedFiles?: readonly { path: string; patch: string }[],
): BuiltViewerContextNotes {
  const files = providedFiles ?? parseDiffToFiles(snapshot.review.rawPatch);
  const patchByPath = new Map(files.map((f) => [f.path, f.patch] as const));
  const sideCache = new Map<string, ReadonlyMap<number, string>>();
  const linesFor = (path: string, side: 'new' | 'old'): ReadonlyMap<number, string> | null => {
    const patch = patchByPath.get(path);
    if (patch === undefined) return null;
    const key = `${side}\0${path}`;
    let cached = sideCache.get(key);
    if (!cached) {
      cached = side === 'new' ? newSideLines(patch) : oldSideLines(patch);
      sideCache.set(key, cached);
    }
    return cached;
  };

  const notes: ViewerContextNote[] = [];
  const guideAuthor = engineLabel(snapshot.generator?.engine, snapshot.generator?.model);

  snapshot.guide.sections.forEach((section, i) => {
    section.diffs.forEach((ref, j) => {
      const patch = patchByPath.get(ref.file);
      if (patch === undefined) return;
      (ref.notes ?? []).forEach((note, k) => {
        const side = note.side ?? 'new';
        if (!isLineRangeInPatch(patch, note.lineStart, note.lineEnd, side)) return;
        notes.push({
          id: `g-${i}-${j}-${k}`,
          writer: 'guide',
          file: ref.file,
          side,
          lineStart: note.lineStart,
          lineEnd: note.lineEnd,
          text: note.text,
          label: 'Review note',
          ...(guideAuthor ? { byLine: `${guideAuthor}, in its review` } : {}),
        });
      });
    });
  });

  (snapshot.threadNotes ?? []).forEach((note, i) => {
    const visible = linesFor(note.file, note.side);
    if (!visible || !visible.has(note.lineEnd)) return;
    notes.push({
      id: `t-${i}`,
      writer: 'thread',
      file: note.file,
      side: note.side,
      lineStart: note.lineStart,
      lineEnd: note.lineEnd,
      text: note.text,
      label: note.agent,
      ...(note.stale ? { stale: note.stale } : {}),
    });
  });

  const byId = new Map<string, ViewerContextNote>();
  const anchorsByFile = new Map<string, ContextNoteAnchor[]>();
  for (const note of notes) {
    byId.set(note.id, note);
    let list = anchorsByFile.get(note.file);
    if (!list) {
      list = [];
      anchorsByFile.set(note.file, list);
    }
    list.push({
      id: note.id,
      filePath: note.file,
      side: note.side,
      lineStart: note.lineStart,
      lineEnd: note.lineEnd,
    });
  }

  return { notes, byId, anchorsByFile };
}

export function useViewerContextNotes(snapshot: GuideSnapshot) {
  const built = useMemo(() => buildViewerContextNotes(snapshot), [snapshot]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const api = useMemo<ViewerNotesApi>(() => ({ byId: built.byId, open, toggle }), [built.byId, open, toggle]);
  const renderContextNote = useCallback((id: string) => <ViewerContextNoteRow id={id} />, []);
  return { api, anchorsByFile: built.anchorsByFile, renderContextNote };
}

export function ViewerContextNotesProvider({ api, children }: { api: ViewerNotesApi; children: ReactNode }) {
  return <ViewerNotesContext.Provider value={api}>{children}</ViewerNotesContext.Provider>;
}

export function ViewerWithContextNotes({
  snapshot,
  children,
}: {
  snapshot: GuideSnapshot;
  children: (getDiffRendererProps: (ctx: GuideDiffRendererContext) => ReadOnlyDiffRendererExtraProps) => ReactNode;
}) {
  const notes = useViewerContextNotes(snapshot);
  const getDiffRendererProps = useCallback(
    ({ file }: GuideDiffRendererContext): ReadOnlyDiffRendererExtraProps => {
      const fileNotes = notes.anchorsByFile.get(file.path);
      return fileNotes ? { contextNotes: fileNotes, renderContextNote: notes.renderContextNote } : EMPTY_DIFF_RENDERER_PROPS;
    },
    [notes.anchorsByFile, notes.renderContextNote],
  );
  return <ViewerContextNotesProvider api={notes.api}>{children(getDiffRendererProps)}</ViewerContextNotesProvider>;
}

export function ViewerContextNoteRow({ id }: { id: string }) {
  const api = useContext(ViewerNotesContext);
  const bodyId = useId();
  const note = api?.byId.get(id);
  if (!api || !note) return null;
  const open = api.open.has(id);
  const lineRange = rangeWord([note.lineStart, note.lineEnd]);
  const rangeMeta = note.side === 'old' ? `L${lineRange} old` : `L${lineRange}`;

  return (
    <div
      className="pgr-ctxn pgr-ctxn-line"
      data-writer={note.writer}
      data-open={open ? '' : undefined}
      data-stale={note.stale ? '' : undefined}
      data-context-note-row={id}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="pgr-ctxn-row"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => api.toggle(id)}
      >
        <span className="pgr-ctxn-h">
          <b>{note.label}</b>
          <span className="pgr-ctxn-range">{rangeMeta}</span>
          {open && note.byLine && (
            <span className="pgr-ctxn-by" dir="auto" aria-hidden="true">
              {'\u00a0· '}
              {note.byLine}
            </span>
          )}
        </span>
        {!open && (
          <span className="pgr-ctxn-first" dir="auto">
            {note.stale ? 'Changed since · ' : ''}
            {note.text}
          </span>
        )}
        <svg className="pgr-ctxn-chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M5 6l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <div className="pgr-ctxn-open" id={bodyId} hidden={!open}>
        {open && (
          <>
            {note.byLine && <span className="sr-only">· {note.byLine}</span>}
            <p className="pgr-ctxn-t" dir="auto">
              {note.text}
            </p>
            {note.stale && (
              <div className="pgr-ctxn-stale" data-context-note-stale="">
                <span>{staleText(note.stale)}</span>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
