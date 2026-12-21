import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { configStore } from '@plannotator/ui/config';
import { resetStorageBackend, setStorageBackend } from '@plannotator/ui/utils/storage';
import { DiffStyleToggle, nextDiffStyleForKey, setViewerDiffStyle } from './DiffStyleToggle';

const PREFIX = 'pgr:';

let store: Map<string, string>;
let fetchCalls: string[];
const originalFetch = globalThis.fetch;

beforeEach(() => {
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
  resetStorageBackend();
  configStore.loadFromBackend();
});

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

  test('persists via pgr:plannotator-diff-style across reload rehydration and fires zero /api/config requests', async () => {
    setViewerDiffStyle('unified');
    expect(configStore.get('diffStyle')).toBe('unified');
    expect(store.get('pgr:plannotator-diff-style')).toBe('unified');

    // Simulate page reload reading back from the storage backend.
    configStore.setLocal('diffStyle', 'split');
    store.set('pgr:plannotator-diff-style', 'unified');
    configStore.loadFromBackend();
    expect(configStore.get('diffStyle')).toBe('unified');

    // Wait past configStore's 300ms debounce to confirm setLocal never schedules POST /api/config.
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(fetchCalls).toEqual([]);
  });

  test('arrow keys toggle between split and unified while other keys are ignored', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      expect(nextDiffStyleForKey('split', key)).toBe('unified');
      expect(nextDiffStyleForKey('unified', key)).toBe('split');
    }
    for (const key of ['Enter', ' ', 'Tab', 'Escape', 'a']) {
      expect(nextDiffStyleForKey('split', key)).toBeNull();
      expect(nextDiffStyleForKey('unified', key)).toBeNull();
    }
  });
});
