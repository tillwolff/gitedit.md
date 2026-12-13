import { describe, expect, it } from 'vitest';
import { DEFAULT_DEMO, routeOf } from '../src/route';

describe('routeOf (the website demo link, F48)', () => {
  it('starts the app at Welcome for the root and unknown paths', () => {
    expect(routeOf('/')).toEqual({ kind: 'app' });
    expect(routeOf('')).toEqual({ kind: 'app' });
    expect(routeOf('/index.html')).toEqual({ kind: 'app' });
    expect(routeOf('/demos')).toEqual({ kind: 'app' });
    expect(routeOf('/x/demo')).toEqual({ kind: 'app' });
  });

  it('opens the demo for /demo, with or without a slash', () => {
    expect(routeOf('/demo')).toEqual({ kind: 'demo', name: DEFAULT_DEMO });
    expect(routeOf('/demo/')).toEqual({ kind: 'demo', name: DEFAULT_DEMO });
    expect(routeOf('//demo//')).toEqual({ kind: 'demo', name: DEFAULT_DEMO });
  });

  it('opens a named demo, and the default one for names it does not have', () => {
    expect(routeOf('/demo/platform')).toEqual({ kind: 'demo', name: 'platform' });
    expect(routeOf('/demo/Platform')).toEqual({ kind: 'demo', name: 'platform' });
    expect(routeOf('/demo/unknown')).toEqual({ kind: 'demo', name: DEFAULT_DEMO });
    expect(routeOf('/demo/%E0%A4%A')).toEqual({ kind: 'demo', name: DEFAULT_DEMO });
  });
});
