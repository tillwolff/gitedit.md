import { describe, expect, it } from 'vitest';
import { isViewerEvent, isViewerRequest } from '../src/viewer';

/** The messages between the app and the Word and PowerPoint viewer frame are checked on arrival (D-40). */
describe('the viewer frame protocol (D-40)', () => {
  it('accepts the requests the app sends and nothing else', () => {
    const show = { type: 'show', id: 1, format: 'docx', key: 'a'.repeat(40), name: 'summary.docx', data: new ArrayBuffer(4) };
    expect(isViewerRequest(show)).toBe(true);
    expect(isViewerRequest({ ...show, data: null })).toBe(true);
    expect(isViewerRequest({ type: 'zoom', zoom: { mode: 'fit' } })).toBe(true);
    expect(isViewerRequest({ type: 'zoom', zoom: { mode: 'percent', percent: 125 } })).toBe(true);
    expect(isViewerRequest({ type: 'scroll', ratio: 0.5 })).toBe(true);
    expect(isViewerRequest({ type: 'hide' })).toBe(true);
    for (const bad of [
      null,
      'show',
      { ...show, format: 'doc' },
      { ...show, id: 0 },
      { ...show, key: 'k'.repeat(129) },
      { ...show, data: new Uint8Array(4) },
      { ...show, data: 'bytes' },
      { type: 'zoom', zoom: { mode: 'percent', percent: 5000 } },
      { type: 'scroll', ratio: 2 },
      { type: 'scroll', ratio: Number.NaN },
      { type: 'eval', code: '1' },
    ])
      expect(isViewerRequest(bad)).toBe(false);
  });

  it('accepts the events the frame sends and nothing else', () => {
    expect(isViewerEvent({ type: 'ready', version: '1' })).toBe(true);
    expect(isViewerEvent({ type: 'progress', id: 2, stage: 'rendering', done: 1, total: null })).toBe(true);
    expect(isViewerEvent({ type: 'shown', id: 2, key: 'k', pages: 3, kept: ['k'] })).toBe(true);
    expect(isViewerEvent({ type: 'missing', id: 2, key: 'k' })).toBe(true);
    expect(isViewerEvent({ type: 'failed', id: 2, message: 'This file could not be shown.' })).toBe(true);
    expect(isViewerEvent({ type: 'link', url: 'https://example.com/' })).toBe(true);
    expect(isViewerEvent({ type: 'scrolled', ratio: 1 })).toBe(true);
    for (const bad of [
      { type: 'progress', id: 2, stage: 'converting', done: 1, total: 2 },
      { type: 'progress', id: 2, stage: 'rendering', done: -1, total: 2 },
      { type: 'shown', id: 2, key: 'k', pages: null, kept: [] },
      { type: 'shown', id: 2, key: 'k', pages: 1, kept: [1] },
      { type: 'failed', id: 2, message: 'x'.repeat(2001) },
      { type: 'link', url: 'u'.repeat(4097) },
      { type: 'open', url: 'https://example.com/' },
    ])
      expect(isViewerEvent(bad)).toBe(false);
  });
});
