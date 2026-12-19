import { describe, expect, test } from 'bun:test';
import { buildGuideSnapshot } from '@plannotator/core/guide-format';
import { FIXTURE_V1_LOCAL } from '@plannotator/core/guide-format-fixtures';
import { buildViewerContextNotes } from './ViewerContextNotes';

const CLEAN_PATCH = [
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

describe('buildViewerContextNotes', () => {
  const { reviewed: _r, ...baseGuide } = FIXTURE_V1_LOCAL.guide;

  test('indexes v4/v5 GuideDiffNote[] and v6 threadNotes (including stale) and skips unplaceable anchors', () => {
    const snap = buildGuideSnapshot({
      guide: {
        ...baseGuide,
        sections: [
          {
            ...baseGuide.sections[0]!,
            diffs: [
              {
                ...baseGuide.sections[0]!.diffs[0]!,
                notes: [
                  { lineStart: 2, lineEnd: 4, text: 'Author note inside hunk.' },
                  { lineStart: 90, lineEnd: 95, text: 'Author note outside hunk — skipped.' },
                ],
              },
            ],
          },
          baseGuide.sections[1]!,
        ],
      },
      reviewed: [false, false],
      review: { rawPatch: CLEAN_PATCH, gitRef: 'main..HEAD', source: FIXTURE_V1_LOCAL.source },
      generator: { engine: 'claude', model: 'sonnet' },
      threadNotes: [
        { file: 'src/auth.ts', side: 'new', lineStart: 2, lineEnd: 3, text: 'Fresh thread note.', agent: 'Claude Code' },
        { file: 'src/auth.ts', side: 'old', lineStart: 2, lineEnd: 2, text: 'Stale old-side note.', agent: 'Codex', stale: { round: 1, lines: [2, 2] } },
        { file: 'src/missing.ts', side: 'new', lineStart: 1, lineEnd: 1, text: 'Missing file — skipped.', agent: 'Claude Code' },
        { file: 'src/auth.ts', side: 'new', lineStart: 80, lineEnd: 85, text: 'Unplaceable line — skipped.', agent: 'Claude Code' },
      ],
      exportedAt: FIXTURE_V1_LOCAL.exportedAt,
    });

    const built = buildViewerContextNotes(snap);
    expect(built.notes.map((n) => ({ id: n.id, writer: n.writer, label: n.label, side: n.side, lineStart: n.lineStart, lineEnd: n.lineEnd, stale: n.stale }))).toEqual([
      { id: 'g-0-0-0', writer: 'guide', label: 'Review note', side: 'new', lineStart: 2, lineEnd: 4, stale: undefined },
      { id: 't-0', writer: 'thread', label: 'Claude Code', side: 'new', lineStart: 2, lineEnd: 3, stale: undefined },
      { id: 't-1', writer: 'thread', label: 'Codex', side: 'old', lineStart: 2, lineEnd: 2, stale: { round: 1, lines: [2, 2] } },
    ]);
    expect(built.anchorsByFile.has('src/auth.ts')).toBe(true);
    expect(built.anchorsByFile.get('src/auth.ts')).toHaveLength(3);
    // Files with no notes get no anchor array so ReadOnlyDiffRenderer receives empty props.
    expect(built.anchorsByFile.has('package.json')).toBe(false);
  });
});
