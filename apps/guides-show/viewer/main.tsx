/**
 * guides.show viewer entry — mounts a portable Guided Review from the snapshot
 * embedded in the exported HTML (`#plannotator-guided-review`), or, on a hosted
 * encrypted page (`<meta name="plannotator-guided-review-payload">`), from the
 * ciphertext it fetches and opens with the key in the URL fragment.
 *
 * Boot order is load-bearing:
 *   1. install a settings backend BEFORE anything reads a setting (configStore
 *      seeds defaults on first read). localStorage when the browser allows it,
 *      so the reader's light/dark choice survives a reload; memory otherwise.
 *      Never cookies: on `file://` they either fail or leak into the reader's
 *      other pages,
 *   2. read + parse the snapshot (embedded first; else the encrypted hosted
 *      path — see ./hosted.tsx),
 *   3. try to prepare a worker (fetch → blob); fall back to main thread,
 *   4. render the same guide chain the review app renders. Hosted pages
 *      (either mode) add a client-side "Download portable guide" control.
 *
 * Decision record: adr/decisions/007-portable-guided-reviews-20260815.md.
 * Hosting contract: adr/implementation/guide-share-hosting.md (section 6).
 */
import './review-styles.css';
import './portable.css';
import React, { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
// setStorageBackend directly (not configurePlannotatorUI): the configure barrel
// statically imports every host seam and their UI, which drags markdown/math
// renderers into a bundle that never uses them.
import { setStorageBackend } from '@plannotator/ui/utils/storage';
import { ThemeProvider } from '@plannotator/ui/components/ThemeProvider';
import { ModeToggle } from '@plannotator/ui/components/ModeToggle';
import { TooltipProvider } from '@plannotator/ui/components/Tooltip';
import {
  GUIDE_HOSTED_META_NAME,
  GUIDE_PAYLOAD_META_NAME,
  readEmbeddedGuideSnapshot,
  type GuideSnapshot,
} from '@plannotator/core/guide-format';
import type { GuideOverviewDiagram } from '@plannotator/core/guide';
import { GuideSectionSkeleton, GuideViewer, type GuideDiffRendererContext } from '@plannotator/guide-viewer';
import { getReadOnlyDiffRendererProps, ReadOnlyDiffRenderer, type ReadOnlyDiffRendererExtraProps } from './ReadOnlyDiffRenderer';
import { PortableWorkerPool, preparePortableWorkerFactory } from './portablePool';

type HostedModule = typeof import('./hosted');
type ViewerContextNotesModule = typeof import('./ViewerContextNotes');
type DiffStyleToggleModule = typeof import('./DiffStyleToggle');

function readHostedMeta(doc: Document): { hostedUrl: string | null; payloadUrl: string | null } {
  const meta = (name: string): string | null => {
    const content = doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content')?.trim();
    return content ? content : null;
  };
  return { hostedUrl: meta(GUIDE_HOSTED_META_NAME), payloadUrl: meta(GUIDE_PAYLOAD_META_NAME) };
}

function snapshotHasInlineNotes(snapshot: GuideSnapshot): boolean {
  if ((snapshot.threadNotes?.length ?? 0) > 0) return true;
  return snapshot.guide.sections.some((section) =>
    section.diffs.some((ref) => (ref.notes?.length ?? 0) > 0),
  );
}

// 1. Settings: localStorage if usable (private mode / disabled storage throw
//    on access), else memory for the life of the page. Keys are namespaced so
//    a hosted guides.show page never collides with anything else on the origin.
const memory = new Map<string, string | null>();
const PREFIX = 'pgr:';
const local = (() => {
  try {
    const probe = `${PREFIX}probe`;
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
})();
setStorageBackend({
  getItem: (key) => {
    if (memory.has(key)) return memory.get(key) ?? null;
    if (local) {
      try {
        return local.getItem(PREFIX + key);
      } catch {
        /* fall back to memory */
      }
    }
    return null;
  },
  setItem: (key, value) => {
    memory.set(key, value);
    if (local) {
      try {
        local.setItem(PREFIX + key, value);
      } catch {
        /* quota or security error */
      }
    }
  },
  removeItem: (key) => {
    memory.set(key, null);
    if (local) {
      try {
        local.removeItem(PREFIX + key);
      } catch {
        /* security error */
      }
    }
  },
});

// The overview diagram's engine loads only for a guide that has one (its own
// chunk; see OverviewDiagram.tsx). HTML pictures are not drawn yet: the chain
// shows its note for them.
const OverviewDiagram = lazy(() => import('./OverviewDiagram'));
function renderOverviewDiagram(diagram: GuideOverviewDiagram): React.ReactNode | null {
  if (diagram.kind !== 'mermaid') return null;
  return (
    <Suspense fallback={<pre className="overflow-x-auto whitespace-pre rounded-md bg-muted/50 p-3 font-mono text-[11px] text-muted-foreground"><code>{diagram.source}</code></pre>}>
      <OverviewDiagram source={diagram.source} />
    </Suspense>
  );
}
/** A chapter's diagram (format version 5): Mermaid, one drawing id per chapter; an HTML picture is not drawn (nothing shows). */
function renderChapterDiagram(diagram: GuideOverviewDiagram, index: number): React.ReactNode | null {
  if (diagram.kind !== 'mermaid') return null;
  return (
    <Suspense fallback={<pre className="overflow-x-auto whitespace-pre rounded-md bg-muted/50 p-3 font-mono text-[11px] text-muted-foreground"><code>{diagram.source}</code></pre>}>
      <OverviewDiagram source={diagram.source} id={`guide-chapter-${index + 1}-diagram`} />
    </Suspense>
  );
}

function SourceLine({ snapshot }: { snapshot: GuideSnapshot }) {
  const s = snapshot.source;
  const parts: React.ReactNode[] = [];
  if (s.kind === 'pr' && s.pr) {
    parts.push(
      <a key="pr" href={s.pr.url} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:text-foreground hover:underline">
        {s.pr.number !== undefined ? `PR #${s.pr.number}` : 'Pull request'}
        {s.pr.title ? ` — ${s.pr.title}` : ''}
      </a>,
    );
  } else if (s.kind === 'commit') {
    parts.push(<span key="c">commit {s.commitSha ? s.commitSha.slice(0, 12) : ''}</span>);
  } else if (s.kind === 'workspace') {
    parts.push(<span key="w">multi-repository workspace</span>);
  } else {
    parts.push(<span key="l">local changes</span>);
  }
  if (s.repo) parts.push(<span key="repo"> · {s.repo}</span>);
  if (s.branch) parts.push(<span key="branch"> · {s.branch}</span>);
  parts.push(<span key="ref"> · {snapshot.review.gitRef}</span>);
  return <>{parts}</>;
}

function ErrorCard({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="mx-auto mt-16 max-w-[60ch] rounded-lg border border-border bg-card px-6 py-5">
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">{detail}</p>
    </div>
  );
}

/**
 * "Made with Plannotator" → plannotator.ai. Portable pages send no referrer
 * (`<meta name="referrer" content="no-referrer">`), so the `ref` query is the
 * only attribution the destination gets. Plain text, muted, no icon: it must
 * read as a credit, not a call to action, next to the guide's own controls.
 */
function BrandLink() {
  return (
    <a
      href="https://plannotator.ai/?ref=guide"
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center rounded-md px-1.5 py-1.5 text-[11.5px] text-muted-foreground transition-colors hover:text-foreground pointer-coarse:px-2.5 pointer-coarse:py-2.5"
      title="Guided Reviews are made with Plannotator"
      data-testid="guide-brand-link"
    >
      Made with Plannotator
    </a>
  );
}

function App({
  snapshot,
  workerFactory,
  hostedMod,
  contextNotesMod,
  diffStyleToggleMod,
  notesLoadFailed,
  hostedLoadFailed,
}: {
  snapshot: GuideSnapshot;
  workerFactory: (() => Worker) | null;
  hostedMod: HostedModule | null;
  contextNotesMod: ViewerContextNotesModule | null;
  diffStyleToggleMod: DiffStyleToggleModule | null;
  notesLoadFailed: boolean;
  hostedLoadFailed: boolean;
}) {
  // Only a hosted page offers the download: a downloaded file IS the export.
  // The attribution link is on every guides.show-rendered page (portable and
  // hosted); the in-app review UI composes its own header and never sees this.
  const HostedDownloadButton = hostedMod?.HostedDownloadButton;
  const DiffStyleToggle = diffStyleToggleMod?.DiffStyleToggle;
  const headerActions = (
    <>
      <BrandLink />
      {HostedDownloadButton && <HostedDownloadButton snapshot={snapshot} scriptUrl={import.meta.url} />}
      {DiffStyleToggle && <DiffStyleToggle />}
      <ModeToggle />
    </>
  );
  const renderGuide = (
    getDiffRendererProps: (ctx: GuideDiffRendererContext) => ReadOnlyDiffRendererExtraProps = getReadOnlyDiffRendererProps,
  ) => (
    <>
      {(notesLoadFailed || hostedLoadFailed) && (
        <div
          role="status"
          data-testid={notesLoadFailed ? 'guide-notes-load-error' : 'guide-hosted-load-error'}
          className="border-b border-border bg-muted/60 px-4 py-2 text-center text-xs text-muted-foreground"
        >
          {notesLoadFailed
            ? 'Inline review notes could not be loaded. Reload the page to try again.'
            : 'Hosted download controls could not be loaded. Reload the page to try again.'}
        </div>
      )}
      <GuideViewer
        snapshot={snapshot}
        DiffRenderer={ReadOnlyDiffRenderer}
        getDiffRendererProps={getDiffRendererProps}
        sourceLine={<SourceLine snapshot={snapshot} />}
        headerActions={headerActions}
        renderOverviewDiagram={renderOverviewDiagram}
        renderChapterDiagram={renderChapterDiagram}
        className="min-h-screen bg-background text-foreground"
      />
    </>
  );
  const view = contextNotesMod ? (
    <contextNotesMod.ViewerWithContextNotes snapshot={snapshot}>
      {(getDiffRendererProps) => renderGuide(getDiffRendererProps)}
    </contextNotesMod.ViewerWithContextNotes>
  ) : (
    renderGuide(getReadOnlyDiffRendererProps)
  );
  return workerFactory ? <PortableWorkerPool workerFactory={workerFactory}>{view}</PortableWorkerPool> : view;
}

async function boot() {
  const rootEl = document.getElementById('root');
  if (!rootEl) throw new Error('portable guide: #root missing');

  const page = readHostedMeta(document);
  const hosted = page.hostedUrl !== null;

  // 2. Snapshot. Embedded when present (downloaded file, or a hosted plain
  //    page); otherwise the hosted encrypted path fetches it. In dev (no
  //    exported document) fall back to a fixture so the viewer can be
  //    iterated on with `vite`.
  let parsed = readEmbeddedGuideSnapshot(document);
  const encrypted = !parsed && page.payloadUrl !== null;
  const hostedModPromise: Promise<HostedModule | null> =
    hosted || encrypted ? import('./hosted') : Promise.resolve(null);
  if (!parsed && !encrypted && import.meta.env.DEV) {
    const { FIXTURE_V1_PR } = await import('@plannotator/core/guide-format-fixtures');
    parsed = { ok: true, value: FIXTURE_V1_PR };
  }

  // The exported document paints a plain fallback ground until we mount; from
  // here on the theme owns the body background.
  document.body.classList.remove('pgr-fallback-body');
  const root = createRoot(rootEl);
  const shell = (children: React.ReactNode, palette: string | undefined) => (
    <React.StrictMode>
      {/* `system` follows the OS live (ThemeProvider watches prefers-color-scheme);
          a stored choice from the header toggle wins over it (readThemePairCookies
          via the storage backend above). Keyed on the palette: the encrypted path
          learns the guide's palette only after the fetch, and the provider reads
          its default once. */}
      <ThemeProvider key={palette ?? ''} defaultTheme="system" defaultColorTheme={palette ?? 'plannotator'}>
        <TooltipProvider>{children}</TooltipProvider>
      </ThemeProvider>
    </React.StrictMode>
  );
  const skeleton = (palette: string | undefined) =>
    root.render(shell(<div className="min-h-screen bg-background text-foreground"><GuideSectionSkeleton /></div>, palette));

  let hostedMod: HostedModule | null = null;
  if (encrypted && page.payloadUrl) {
    // Hosted encrypted page: the host stamped WHERE the ciphertext is; the key
    // is ours alone (URL fragment, never sent). Skeleton while it travels.
    skeleton(undefined);
    try {
      hostedMod = await hostedModPromise;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      root.render(
        shell(
          <ErrorCard
            title="This guide could not be opened"
            detail={`Could not load the hosted viewer module (${detail}). Reload the page to try again.`}
          />,
          undefined,
        ),
      );
      return;
    }
    const loaded = await hostedMod!.loadHostedEncryptedSnapshot(page.payloadUrl, location.hash);
    switch (loaded.kind) {
      case 'missing-key':
        root.render(shell(<ErrorCard title="This link is missing its key" detail="The key is the part of the link after #. Ask for the full link, including the fragment." />, undefined));
        return;
      case 'unavailable':
        root.render(shell(<ErrorCard title="This guide is no longer available" detail={`It may have been removed or expired. (${loaded.detail})`} />, undefined));
        return;
      case 'wrong-key':
        root.render(shell(<ErrorCard title="The key in this link does not open this guide" detail="The part after # is wrong or incomplete. Ask for the link again." />, undefined));
        return;
      case 'invalid':
        root.render(shell(<ErrorCard title="This guide could not be opened" detail={`${loaded.path}: ${loaded.message}`} />, undefined));
        return;
      case 'ok':
        parsed = { ok: true, value: loaded.snapshot };
        break;
    }
  }

  if (!parsed) {
    root.render(shell(<ErrorCard title="No guide found in this document" detail={`Expected a <script id="plannotator-guided-review" type="application/json"> element.`} />, undefined));
    return;
  }
  if (parsed.ok === false) {
    root.render(shell(<ErrorCard title="This guide could not be opened" detail={`${parsed.error.path}: ${parsed.error.message}`} />, undefined));
    return;
  }
  const palette = parsed.value.theme?.palette;

  // 3. Worker + optional chunks (best effort, in parallel).
  //    Preparing the worker means fetching its script and probing how this
  //    browser lets us construct one, so show the guide's own loading state
  //    meanwhile instead of the plain-text fallback.
  skeleton(palette);
  const wantsNotes = snapshotHasInlineNotes(parsed.value);
  let notesLoadFailed = false;
  let hostedLoadFailed = false;
  const [workerFactory, resolvedHostedMod, contextNotesMod, diffStyleToggleMod] = await Promise.all([
    preparePortableWorkerFactory(),
    hostedMod
      ? Promise.resolve(hostedMod)
      : hostedModPromise.catch(() => {
          if (hosted) hostedLoadFailed = true;
          return null;
        }),
    wantsNotes
      ? import('./ViewerContextNotes').catch(() => {
          notesLoadFailed = true;
          return null;
        })
      : Promise.resolve(null),
    import('./DiffStyleToggle').catch(() => null),
  ]);
  // 4. Render. Observable for smoke tests and support: which highlighting path
  //    this page took, and whether it is a hosted page.
  document.documentElement.dataset.pgrHighlighter = workerFactory ? 'worker' : 'main-thread';
  if (hosted) document.documentElement.dataset.pgrHosted = encrypted ? 'encrypted' : 'plain';
  if (notesLoadFailed) document.documentElement.dataset.pgrNotesError = '1';
  if (hostedLoadFailed) document.documentElement.dataset.pgrHostedError = '1';
  root.render(
    shell(
      <App
        snapshot={parsed.value}
        workerFactory={workerFactory}
        hostedMod={hosted ? resolvedHostedMod : null}
        contextNotesMod={contextNotesMod}
        diffStyleToggleMod={diffStyleToggleMod}
        notesLoadFailed={notesLoadFailed}
        hostedLoadFailed={hostedLoadFailed}
      />,
      palette,
    ),
  );
}

void boot();
