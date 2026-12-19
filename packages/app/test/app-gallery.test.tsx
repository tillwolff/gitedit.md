import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';
import { parseLocation } from '../src/router';
import { createMockServices, type MockAppServices } from '../src/services/mock';

/**
 * `#/gallery` (every designed state on sample data) opens in dev:web and the desktop app, not in the web app, which
 * passes `gallery={false}` (F58 security review, round 3 hardening): there the address leads to the start page.
 */
let services: MockAppServices | null = null;
afterEach(() => {
  cleanup();
  history.replaceState(null, '', '#/');
  services?.dispose();
  services = null;
});

describe('the gallery', () => {
  it('leads to the start page in the web app', async () => {
    history.replaceState(null, '', '#/gallery');
    services = createMockServices({ latencyMs: 0 });
    render(<App services={services} gallery={false} />);
    await waitFor(() => expect(parseLocation(location.hash).route.screen).toBe('welcome'));
    expect(screen.queryByTestId('screen-gallery')).toBeNull();
  });

  it('stays open where it is on', async () => {
    history.replaceState(null, '', '#/gallery');
    services = createMockServices({ latencyMs: 0 });
    render(<App services={services} />);
    expect(await screen.findByTestId('screen-gallery', {}, { timeout: 15_000 })).toBeTruthy();
    expect(parseLocation(location.hash).route.screen).toBe('gallery');
  });
});
