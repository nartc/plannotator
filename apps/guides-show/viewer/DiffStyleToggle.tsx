import React, { useRef } from 'react';
import { configStore, useConfigValue } from '@plannotator/ui/config';

export type ViewerDiffStyle = 'split' | 'unified';

const OPTIONS: readonly { id: ViewerDiffStyle; label: string }[] = [
  { id: 'split', label: 'Split' },
  { id: 'unified', label: 'Unified' },
];

const BUTTON_BASE =
  'rounded-sm px-2 py-1 font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';
const BUTTON_ACTIVE = 'bg-background text-foreground shadow-xs';
const BUTTON_INACTIVE = 'text-muted-foreground hover:text-foreground';

/**
 * Persist a viewer diff layout choice locally via `configStore.setLocal` so
 * `ReadOnlyDiffRenderer` updates live and the viewer's `pgr:` storage backend
 * remembers it without firing a spurious `POST /api/config`.
 */
export function setViewerDiffStyle(next: ViewerDiffStyle): void {
  if (configStore.get('diffStyle') !== next) {
    configStore.setLocal('diffStyle', next);
  }
}

/** Return the toggled layout for arrow-key radio navigation, or null for other keys. */
export function nextDiffStyleForKey(current: ViewerDiffStyle, key: string): ViewerDiffStyle | null {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown') {
    return null;
  }
  return current === 'split' ? 'unified' : 'split';
}

export interface DiffStyleToggleRefs {
  current: Record<ViewerDiffStyle, { focus(): void } | null>;
}

/**
 * Render the Split | Unified radiogroup element tree. Kept directly callable
 * so unit tests can exercise the real `onClick`, `onKeyDown`, and focus `ref`
 * wiring without global DOM registration.
 */
export function renderDiffStyleToggle(
  diffStyle: ViewerDiffStyle,
  refs: DiffStyleToggleRefs,
  onSelect: (next: ViewerDiffStyle) => void = setViewerDiffStyle,
): React.ReactElement {
  const onKeyDown = (event: Pick<React.KeyboardEvent<HTMLButtonElement>, 'key' | 'preventDefault'>) => {
    const next = nextDiffStyleForKey(diffStyle, event.key);
    if (!next) return;
    event.preventDefault();
    onSelect(next);
    refs.current[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="Diff layout"
      data-testid="guide-diff-style-toggle"
      data-diff-style={diffStyle}
      className="hidden lg:flex items-center rounded-md border border-border/60 bg-muted/50 p-0.5 text-[11.5px]"
    >
      {OPTIONS.map(({ id, label }) => {
        const active = diffStyle === id;
        return (
          <button
            key={id}
            ref={(el) => {
              refs.current[id] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            data-testid={`guide-diff-style-${id}`}
            onClick={() => onSelect(id)}
            onKeyDown={onKeyDown}
            className={`${BUTTON_BASE} ${active ? BUTTON_ACTIVE : BUTTON_INACTIVE}`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Compact Split | Unified diff layout toggle for the portable/self-hosted
 * Guides viewer header. Hidden below Tailwind's `lg` (1024px), matching
 * `ReadOnlyDiffRenderer`'s narrow-viewport unified lock so mobile readers
 * never see a no-op control.
 */
export function DiffStyleToggle() {
  const diffStyle = useConfigValue('diffStyle');
  const refs = useRef<Record<ViewerDiffStyle, HTMLButtonElement | null>>({
    split: null,
    unified: null,
  });
  return renderDiffStyleToggle(diffStyle, refs, setViewerDiffStyle);
}
