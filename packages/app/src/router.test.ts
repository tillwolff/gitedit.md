import { describe, expect, it } from 'vitest';
import { formatLocation, parseLocation, REPOSITORY_SCREENS, SETTINGS_DIALOGS, SETTINGS_SECTIONS, type Route } from './router';

describe('router: Settings route (Settings board)', () => {
  it('parses the section and the dialog', () => {
    expect(parseLocation('#/settings').route).toEqual({ screen: 'settings' });
    expect(parseLocation('#/settings?section=git').route).toEqual({ screen: 'settings', section: 'git' });
    expect(parseLocation('#/settings?section=spelling&dialog=add-language').route).toEqual({ screen: 'settings', section: 'spelling', dialog: 'add-language' });
    expect(parseLocation('#/settings?dialog=words').route).toEqual({ screen: 'settings', dialog: 'words' });
  });

  it('drops unknown sections, dialogs and params', () => {
    expect(parseLocation('#/settings?section=network').route).toEqual({ screen: 'settings' });
    expect(parseLocation('#/settings?section=GIT').route).toEqual({ screen: 'settings' });
    expect(parseLocation('#/settings?section=git&dialog=reset').route).toEqual({ screen: 'settings', section: 'git' });
    expect(parseLocation('#/settings?path=docs%2Fx.md&section=').route).toEqual({ screen: 'settings' });
  });

  it('formats and parses back every section and dialog', () => {
    for (const section of SETTINGS_SECTIONS) {
      const route: Route = { screen: 'settings', section };
      expect(formatLocation({ route })).toBe(`#/settings?section=${section}`);
      expect(parseLocation(formatLocation({ route })).route).toEqual(route);
    }
    for (const dialog of SETTINGS_DIALOGS) {
      const route: Route = { screen: 'settings', section: 'spelling', dialog };
      expect(parseLocation(formatLocation({ route })).route).toEqual(route);
    }
    expect(formatLocation({ route: { screen: 'settings' } })).toBe('#/settings');
  });

  it('keeps an overlay next to the settings params', () => {
    const loc = parseLocation('#/settings?section=accounts&overlay=quick-open');
    expect(loc.route).toEqual({ screen: 'settings', section: 'accounts' });
    expect(loc.overlay).toBe('quick-open');
  });

  it('has no About screen any more (Help opens the About dialog): #/about goes to Welcome', () => {
    expect(parseLocation('#/about').route).toEqual({ screen: 'welcome' });
  });

  it("gives the web start page's dialogs an address, and drops unknown ones and other screens' (WebStart, D-60)", () => {
    for (const dialog of ['open-repository', 'how-it-works', 'sign-in'] as const) {
      const hash = formatLocation({ route: { screen: 'welcome', dialog } });
      expect(hash).toBe(`#/welcome?dialog=${dialog}`);
      expect(parseLocation(hash).route).toEqual({ screen: 'welcome', dialog });
    }
    expect(parseLocation('#/welcome?dialog=words').route).toEqual({ screen: 'welcome' });
    expect(parseLocation('#/about?dialog=how-it-works').route).toEqual({ screen: 'welcome' });
    const remove = formatLocation({ route: { screen: 'welcome', dialog: 'remove-repository', repo: 'r1' } });
    expect(parseLocation(remove).route).toEqual({ screen: 'welcome', dialog: 'remove-repository', repo: 'r1' });
    expect(parseLocation('#/welcome?dialog=sign-in&repo=r1').route).toEqual({ screen: 'welcome', dialog: 'sign-in' });
  });

  it('gives Sign in its git host, only for known hosts and only on Sign in (WebSignIn, D-60)', () => {
    const hash = formatLocation({ route: { screen: 'welcome', dialog: 'sign-in', host: 'gitlab' } });
    expect(hash).toBe('#/welcome?dialog=sign-in&host=gitlab');
    expect(parseLocation(hash).route).toEqual({ screen: 'welcome', dialog: 'sign-in', host: 'gitlab' });
    expect(parseLocation('#/welcome?dialog=sign-in&host=sourceforge').route).toEqual({ screen: 'welcome', dialog: 'sign-in' });
    expect(parseLocation('#/welcome?dialog=open-repository&host=gitlab').route).toEqual({ screen: 'welcome', dialog: 'open-repository' });
  });

  it('lists the screens that need a repository (not Welcome, Setup, Settings or the gallery)', () => {
    expect([...REPOSITORY_SCREENS].sort()).toEqual(['changes', 'commit', 'compare', 'diagram', 'file', 'folder', 'graph', 'history', 'merge', 'page']);
    for (const s of ['welcome', 'setup', 'settings', 'gallery'] as const) expect(REPOSITORY_SCREENS.has(s)).toBe(false);
  });
});

describe('router: File screen (FR-ASSET-12, D-40)', () => {
  it('parses and formats the path and an optional version', () => {
    const route: Route = { screen: 'file', path: 'docs/reports/q3 review.assets/report.pdf' };
    expect(formatLocation({ route })).toBe('#/file?path=docs%2Freports%2Fq3+review.assets%2Freport.pdf');
    expect(parseLocation(formatLocation({ route })).route).toEqual(route);
    const old: Route = { screen: 'file', path: 'docs/a.xlsx', rev: '5b20d4e' };
    expect(parseLocation(formatLocation({ route: old })).route).toEqual(old);
    expect(parseLocation('#/file').route).toEqual({ screen: 'file', path: '' });
  });
});
