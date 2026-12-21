import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { configStore } from '@plannotator/ui/config';
import { resetStorageBackend, setStorageBackend } from '@plannotator/ui/utils/storage';
import {
  DiffStyleToggle,
  renderDiffStyleToggle,
  setViewerDiffStyle,
  type DiffStyleToggleRefs,
  type ViewerDiffStyle,
} from './DiffStyleToggle';

const PREFIX = 'pgr:';

let store: Map<string, string>;
let fetchCalls: string[];
let originalDiffStyle: ViewerDiffStyle;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  originalDiffStyle = configStore.get('diffStyle');
  store = new Map<string, string>();
  fetchCalls = [];
  setStorageBackend({
    getItem: (key) => store.get(PREFIX + key) ?? null,
    setItem: (key, value) => {
      store.set(PREFIX + key, value);
    },
    removeItem: (key) => {
      store.delete(PREFIX + key);
    },
  });
  configStore.setLocal('diffStyle', 'split');
  store.clear();
  configStore.loadFromBackend();
  globalThis.fetch = ((input: RequestInfo | URL) => {
    fetchCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return Promise.resolve(new Response('unexpected', { status: 500 }));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  // Restore the singleton value while the isolated backend is still installed
  // so resetting to the default backend never leaks mutated state.
  configStore.setLocal('diffStyle', originalDiffStyle);
  resetStorageBackend();
  configStore.loadFromBackend();
});

interface ButtonElementProps {
  ref?: (el: { focus(): void } | null) => void;
  onClick?: () => void;
  onKeyDown?: (event: { key: string; preventDefault: () => void }) => void;
  'data-testid'?: string;
}

function radioButtons(style: ViewerDiffStyle, refs: DiffStyleToggleRefs) {
  const tree = renderDiffStyleToggle(style, refs, setViewerDiffStyle) as React.ReactElement<{
    children: React.ReactElement<ButtonElementProps>[];
  }>;
  const buttons = tree.props.children;
  const split = buttons.find((el) => el.props['data-testid'] === 'guide-diff-style-split')!;
  const unified = buttons.find((el) => el.props['data-testid'] === 'guide-diff-style-unified')!;
  return { split, unified };
}

describe('DiffStyleToggle', () => {
  test('renders accessible radiogroup hidden below lg and reflects split/unified state changes', () => {
    const splitHtml = renderToStaticMarkup(React.createElement(DiffStyleToggle));
    expect(splitHtml).toContain('role="radiogroup"');
    expect(splitHtml).toContain('aria-label="Diff layout"');
    expect(splitHtml).toContain('data-diff-style="split"');
    expect(splitHtml).toContain('hidden lg:flex');
    expect(splitHtml).toMatch(/role="radio"[^>]*aria-checked="true"[^>]*tabindex="0"[^>]*data-testid="guide-diff-style-split"/);
    expect(splitHtml).toMatch(/role="radio"[^>]*aria-checked="false"[^>]*tabindex="-1"[^>]*data-testid="guide-diff-style-unified"/);

    setViewerDiffStyle('unified');
    const unifiedHtml = renderToStaticMarkup(React.createElement(DiffStyleToggle));
    expect(unifiedHtml).toContain('data-diff-style="unified"');
    expect(unifiedHtml).toMatch(/role="radio"[^>]*aria-checked="false"[^>]*tabindex="-1"[^>]*data-testid="guide-diff-style-split"/);
    expect(unifiedHtml).toMatch(/role="radio"[^>]*aria-checked="true"[^>]*tabindex="0"[^>]*data-testid="guide-diff-style-unified"/);
  });

  test('click and arrow-key handlers update configStore, persist via pgr: storage, transfer focus, and send zero /api/config requests', async () => {
    const refs: DiffStyleToggleRefs = { current: { split: null, unified: null } };
    const focused: ViewerDiffStyle[] = [];

    const bind = (style: ViewerDiffStyle) => {
      const buttons = radioButtons(style, refs);
      // Invoke the real ref callbacks returned on the button elements.
      buttons.split.props.ref?.({ focus: () => focused.push('split') });
      buttons.unified.props.ref?.({ focus: () => focused.push('unified') });
      return buttons;
    };

    // Click Unified button directly through the rendered element's onClick handler.
    const initial = bind('split');
    initial.unified.props.onClick?.();
    expect(configStore.get('diffStyle')).toBe('unified');
    expect(store.get('pgr:plannotator-diff-style')).toBe('unified');

    // Simulate reload rehydration from the persisted storage backend.
    configStore.setLocal('diffStyle', 'split');
    store.set('pgr:plannotator-diff-style', 'unified');
    configStore.loadFromBackend();
    expect(configStore.get('diffStyle')).toBe('unified');

    // All four arrow keys toggle selection, call preventDefault(), and move focus to the sibling radio.
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      const current = configStore.get('diffStyle');
      const expected: ViewerDiffStyle = current === 'split' ? 'unified' : 'split';
      const buttons = bind(current);
      const activeBtn = current === 'split' ? buttons.split : buttons.unified;
      let prevented = false;
      activeBtn.props.onKeyDown?.({ key, preventDefault: () => { prevented = true; } });
      expect(prevented).toBe(true);
      expect(configStore.get('diffStyle')).toBe(expected);
      expect(store.get('pgr:plannotator-diff-style')).toBe(expected);
      expect(focused[focused.length - 1]).toBe(expected);
    }

    // Non-arrow keys (Tab, Enter, Space) do not preventDefault, change selection, or steal focus.
    const current = configStore.get('diffStyle');
    const focusCountBefore = focused.length;
    const buttons = bind(current);
    for (const key of ['Tab', 'Enter', ' ', 'Escape']) {
      let prevented = false;
      buttons.split.props.onKeyDown?.({ key, preventDefault: () => { prevented = true; } });
      expect(prevented).toBe(false);
    }
    expect(configStore.get('diffStyle')).toBe(current);
    expect(focused.length).toBe(focusCountBefore);

    // Wait past configStore's 300ms debounce to confirm setLocal never schedules POST /api/config.
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(fetchCalls).toEqual([]);
  });
});
