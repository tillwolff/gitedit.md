import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import download from '../nginx/download.js';
import { DOWNLOAD_IDS } from '../src/platform';
import { DEFAULT_SITE_CONFIG, describeAvailability, latestDownloads, publishedDownloadIds, renderIndexHtml, resolveSiteConfig } from '../vite.config';
import { nginxSecurityHeaders } from '../../../scripts/lib/nginx-headers.mjs';

const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
/** Every page of the site (the build inputs in vite.config.ts). */
const PAGES = [
  '../index.html',
  '../ai.html',
  '../release-notes.html',
  '../imprint.html',
  '../privacy.html',
  '../code-signing-policy.html',
  '../404.html',
] as const;
const pageHtml = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('resolveSiteConfig', () => {
  it('defaults to the nginx download route and no web app', () => {
    expect(resolveSiteConfig({})).toEqual(DEFAULT_SITE_CONFIG);
    expect(DEFAULT_SITE_CONFIG.downloadBaseUrl).toBe('/download/');
    expect(resolveSiteConfig({ VITE_DOWNLOAD_BASE_URL: '', VITE_WEB_APP_URL: '', VITE_WEB_DEMO_URL: ' ' })).toEqual(DEFAULT_SITE_CONFIG);
  });

  it('takes absolute http(s) URLs and root-relative paths', () => {
    const config = resolveSiteConfig({ VITE_DOWNLOAD_BASE_URL: 'https://downloads.example.org/gitedit/', VITE_WEB_APP_URL: '/app/' });
    expect(config.downloadBaseUrl).toBe('https://downloads.example.org/gitedit/');
    expect(config.webAppUrl).toBe('/app/');
    expect(resolveSiteConfig({ VITE_WEB_DEMO_URL: 'https://app.example.org/demo' }).webDemoUrl).toBe('https://app.example.org/demo');
  });

  it('rejects other schemes and protocol-relative URLs', () => {
    expect(() => resolveSiteConfig({ VITE_WEB_APP_URL: 'javascript:alert(1)' })).toThrow(/VITE_WEB_APP_URL/);
    expect(() => resolveSiteConfig({ VITE_WEB_DEMO_URL: 'data:text/html,x' })).toThrow(/VITE_WEB_DEMO_URL/);
    expect(() => resolveSiteConfig({ VITE_DOWNLOAD_BASE_URL: '//evil.example/' })).toThrow(/VITE_DOWNLOAD_BASE_URL/);
  });

  it('reads every published version from VITE_DOWNLOADS, the newest per platform for the download list (D-26)', () => {
    expect(resolveSiteConfig({}).downloads).toBeNull();
    expect(resolveSiteConfig({}).releases).toBeNull();
    expect(resolveSiteConfig({ VITE_DOWNLOADS: ' ' }).downloads).toBeNull();
    expect(resolveSiteConfig({ VITE_DOWNLOADS: '{"versions":{}}' })).toMatchObject({ downloads: {}, releases: {} });
    const entry = (version: string, size: number) => ({ version, size, sha256: 'ab', commit: 'f2ad688', uploadedAt: '2026-10-07T12:00:00Z' });
    const manifest = {
      versions: {
        '0.10.0': { 'macos-arm64': entry('0.10.0', 3) },
        '0.2.0': { windows: entry('0.2.0', 115998525), 'macos-arm64': entry('0.2.0', 2) },
        '0.9.1': { windows: entry('0.9.1', 1) },
      },
    };
    const config = resolveSiteConfig({ VITE_DOWNLOADS: JSON.stringify(manifest) });
    expect(config.downloads).toEqual({ windows: { version: '0.9.1', size: 1 }, 'macos-arm64': { version: '0.10.0', size: 3 } });
    expect(config.releases?.['0.2.0']).toEqual({ windows: { version: '0.2.0', size: 115998525 }, 'macos-arm64': { version: '0.2.0', size: 2 } });
    expect(latestDownloads({})).toEqual({});
  });

  it('reads the newest beta per platform from VITE_BETA_DOWNLOADS (D-41)', () => {
    expect(resolveSiteConfig({}).betaDownloads).toBeNull();
    expect(resolveSiteConfig({ VITE_BETA_DOWNLOADS: '{"versions":{}}' }).betaDownloads).toEqual({});
    const entry = (version: string, size: number) => ({ version, size, sha256: 'ab', commit: 'f2ad688', uploadedAt: '2026-10-22T12:00:00Z' });
    const manifest = {
      versions: {
        '0.11.0-beta.10': { windows: entry('0.11.0-beta.10', 10) },
        '0.11.0-beta.9': { windows: entry('0.11.0-beta.9', 9), 'linux-deb': entry('0.11.0-beta.9', 2) },
        '0.10.0-beta.12': { windows: entry('0.10.0-beta.12', 1) },
      },
    };
    const config = resolveSiteConfig({ VITE_BETA_DOWNLOADS: JSON.stringify(manifest) });
    expect(config.betaDownloads).toEqual({ windows: { version: '0.11.0-beta.10', size: 10 }, 'linux-deb': { version: '0.11.0-beta.9', size: 2 } });
    // Neither manifest takes the other channel's versions.
    expect(() => resolveSiteConfig({ VITE_BETA_DOWNLOADS: JSON.stringify({ versions: { '0.11.0': { windows: entry('0.11.0', 1) } } }) })).toThrow(
      /VITE_BETA_DOWNLOADS: "0.11.0" is not a version/,
    );
    expect(() => resolveSiteConfig({ VITE_DOWNLOADS: JSON.stringify(manifest) })).toThrow(/VITE_DOWNLOADS: "0.11.0-beta.10" is not a version/);
  });

  it('rejects a malformed downloads manifest', () => {
    const resolve = (value: unknown) => () => resolveSiteConfig({ VITE_DOWNLOADS: typeof value === 'string' ? value : JSON.stringify(value) });
    const versions = (builds: unknown, version = '1.0.0') => ({ versions: { [version]: builds } });
    expect(resolve('not json')).toThrow(/VITE_DOWNLOADS/);
    expect(resolve([])).toThrow(/JSON object/);
    expect(resolve({ windows: { version: '1.0.0', size: 1 } })).toThrow(/"versions"/);
    expect(resolve(versions({ solaris: { version: '1.0.0', size: 1 } }))).toThrow(/unknown download "solaris"/);
    expect(resolve(versions({ windows: { version: '1.0.0', size: 1 } }, '<b>1</b>'))).toThrow(/not a version/);
    expect(resolve(versions({ windows: { version: '1.0.0', size: 1 } }, '1.0.0-beta'))).toThrow(/not a version/);
    expect(resolve(versions({ windows: { version: '1.0.1', size: 1 } }))).toThrow(/needs the version "1.0.0"/);
    expect(resolve(versions({ windows: { version: '1.0.0', size: -1 } }))).toThrow(/size/);
    expect(resolve(versions({ windows: '1.0.0' }))).toThrow(/version/);
    expect(resolve(versions('1.0.0'))).toThrow(/must be an object/);
  });

  it('requires the download base to end with "/" and carry no query or fragment', () => {
    expect(() => resolveSiteConfig({ VITE_DOWNLOAD_BASE_URL: '/download' })).toThrow(/VITE_DOWNLOAD_BASE_URL/);
    expect(() => resolveSiteConfig({ VITE_DOWNLOAD_BASE_URL: 'https://x.example/?a=/' })).toThrow(/VITE_DOWNLOAD_BASE_URL/);
    expect(() => resolveSiteConfig({ VITE_DOWNLOAD_BASE_URL: 'https://x.example/#/' })).toThrow(/VITE_DOWNLOAD_BASE_URL/);
  });
});

describe('renderIndexHtml', () => {
  it('fills every placeholder', () => {
    const html = renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, webAppUrl: 'https://app.example.org/' });
    expect(html).not.toMatch(/%GITEDIT_[A-Z_]+%/);
    expect(html).toContain('href="/release-notes"');
    expect(html).toContain('href="https://app.example.org/"');
  });

  it('links every download item to its platform route (D-25)', () => {
    const html = renderIndexHtml(indexHtml, DEFAULT_SITE_CONFIG);
    const items = [...html.matchAll(/data-download="([a-z0-9-]+)"[\s\S]*?<a [^>]*href="([^"]+)"/g)].map(([, id, href]) => [id, href]);
    expect(items).toEqual(Object.keys(download.OBJECTS).map((id) => [id, `/download/${id}`]));
  });

  it('shows the version of every published download and "Coming soon" for the others (D-26)', () => {
    const html = renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, downloads: { windows: { version: '0.2.0', size: 115998525 } } });
    const items = Object.fromEntries(
      [...html.matchAll(/<li\s+class="download-item"\s+data-download="([a-z0-9-]+)"[\s\S]*?<\/li>/g)].map(([item, id]) => [id, item]),
    );
    expect(Object.keys(items)).toEqual([...DOWNLOAD_IDS]);
    expect(items['windows']).toContain('<p class="download-item__version">Version 0.2.0 · 116 MB</p>');
    expect(items['windows']).toContain('href="/download/windows"');
    for (const id of DOWNLOAD_IDS.filter((other) => other !== 'windows')) {
      expect(items[id]).toContain('<span class="button button--small button--unavailable">Coming soon</span>');
      expect(items[id]).not.toMatch(/<a |Version /);
    }
  });

  it('offers every published beta in the Beta box, with its version (D-41)', () => {
    const html = renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, betaDownloads: { windows: { version: '0.11.0-beta.3', size: 270e6 } } });
    const box = html.match(/<section id="beta"[\s\S]*?<\/section>/)?.[0] ?? '';
    const rows = [...box.matchAll(/<li class="download-item" data-beta-download="([a-z0-9-]+)">[\s\S]*?<\/li>/g)];
    expect(rows.map(([, id]) => id)).toEqual(['windows']);
    expect(rows[0]?.[0]).toContain('<p class="download-item__version">Version 0.11.0-beta.3 · 270 MB</p>');
    expect(rows[0]?.[0]).toContain('href="/download/beta/windows"');
    expect(html).not.toMatch(/<!-- \/?beta(-downloads)? -->/);
    // The download list and the buttons that point at the visitor's build stay with the released app.
    expect(html.match(/data-download="windows"/g)).toHaveLength(1);
  });

  it('offers every platform as a beta without a manifest (dev), and leaves the box out without a beta', () => {
    const dev = renderIndexHtml(indexHtml, DEFAULT_SITE_CONFIG);
    expect([...dev.matchAll(/data-beta-download="([a-z0-9-]+)"[\s\S]*?href="([^"]+)"/g)].map(([, id, href]) => [id, href])).toEqual(
      DOWNLOAD_IDS.map((id) => [id, `/download/beta/${id}`]),
    );
    expect(dev).not.toContain('Version ');
    const none = renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, betaDownloads: {} });
    expect(none).not.toContain('id="beta"');
    expect(none).not.toContain('data-beta-download');
    expect(none).not.toMatch(/<!-- \/?beta/);
  });

  it('links the web app when it is configured', () => {
    const html = renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, webAppUrl: 'https://app.example.org/' });
    expect(html).toContain('Open the web version');
    expect(html).not.toContain('Web version coming soon');
    expect(html).not.toContain('Coming soon: the same app in your browser');
    expect(html).not.toContain('web app coming soon');
    expect(html).not.toContain('web-app:');
  });

  it('says "coming soon" instead of linking when there is no web app', () => {
    const html = renderIndexHtml(indexHtml, DEFAULT_SITE_CONFIG);
    expect(html).toContain('Web version coming soon');
    expect(html).toContain('Coming soon: the same app in your browser');
    expect(html).not.toContain('Open the web version');
    expect(html).not.toContain('web-app:');
  });

  it('offers the demo in the hero and the download section when it is configured', () => {
    const demo = 'https://app.example.org/demo';
    const hero = (config: Parameters<typeof renderIndexHtml>[1]) => renderIndexHtml(indexHtml, config).match(/<div class="actions">[\s\S]*?<\/div>/)?.[0] ?? '';
    for (const webAppUrl of ['', 'https://app.example.org/']) {
      const config = { ...DEFAULT_SITE_CONFIG, webAppUrl, webDemoUrl: demo };
      const html = renderIndexHtml(indexHtml, config);
      expect(hero(config)).toContain(`<a class="button button--secondary" href="${demo}">Try GitEdit.md in your browser</a>`);
      expect(hero(config)).not.toMatch(/web version/i);
      expect(html).toContain(`<a href="${demo}">Try the demo in your browser</a>`);
      expect(html).not.toMatch(/web-(demo|app):/);
    }
    // Without the web app, the rest of the page still says it is coming.
    expect(renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, webDemoUrl: demo })).toContain('Coming soon: the same app in your browser');
    // The download section still links the web app next to the demo.
    expect(renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, webAppUrl: 'https://app.example.org/', webDemoUrl: demo })).toContain(
      '<a href="https://app.example.org/">Open the web version</a>',
    );
  });

  it('leaves the demo out when it is not configured', () => {
    for (const webAppUrl of ['', 'https://app.example.org/']) {
      const html = renderIndexHtml(indexHtml, { ...DEFAULT_SITE_CONFIG, webAppUrl });
      expect(html).not.toMatch(/%GITEDIT_WEB_DEMO_URL%|Try GitEdit\.md in your browser|Try the demo in your browser/);
      expect(html).not.toMatch(/web-(demo|app):/);
    }
  });

  it('says which systems the app is available for in the hero', () => {
    const pill = (config: Parameters<typeof renderIndexHtml>[1]) => renderIndexHtml(indexHtml, config).match(/<p class="pill">[\s\S]*?<\/p>/)?.[0] ?? '';
    expect(pill(DEFAULT_SITE_CONFIG)).toContain('Windows, macOS and Linux');
    expect(pill({ ...DEFAULT_SITE_CONFIG, downloads: { windows: { version: '0.2.0', size: 1 } } })).toContain('Windows now, macOS and Linux soon');
  });

  it('links the published source code from every footer and names the AGPL-3.0 next to the downloads (D-46)', () => {
    const source = '<a href="https://github.com/tillwolff/gitedit.md">Source code</a>';
    for (const file of PAGES) {
      // Source comments (the mark's attribution) are not shown on the page.
      const html = pageHtml(file).replace(/<!--[\s\S]*?-->/g, '');
      const footer = /<ul class="site-footer__links">[\s\S]*?<\/ul>/.exec(html)?.[0] ?? '';
      expect({ file, footer: footer.includes(source) }).toEqual({ file, footer: true });
      expect(html).not.toMatch(/MIT licen[cs]e|%GITEDIT_REPO_URL%/i);
      expect(html).toContain('Free to use');
    }
    const download = /<section id="download"[\s\S]*?<\/section>/.exec(indexHtml)?.[0] ?? '';
    expect(download).toContain('open source under the AGPL-3.0');
    expect(download).toContain('<a href="https://github.com/tillwolff/gitedit.md">source code</a>');
  });

  it('links the GitHub repository from every header menu, after the release notes (D-46)', () => {
    for (const file of PAGES) {
      const nav = /<ul class="site-nav">[\s\S]*?<\/ul>/.exec(pageHtml(file))?.[0] ?? '';
      const links = [...nav.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`);
      expect({ file, last: links.slice(-2) }).toEqual({ file, last: ['Release notes /release-notes', 'GitHub https://github.com/tillwolff/gitedit.md'] });
    }
  });

  it('links the imprint, the privacy policy and the code signing policy from every footer', () => {
    for (const file of PAGES) {
      const footer = /<ul class="site-footer__links">[\s\S]*?<\/ul>/.exec(pageHtml(file))?.[0] ?? '';
      expect({
        file,
        imprint: /<a href="\/imprint"( aria-current="page")?>Imprint<\/a>/.test(footer),
        privacy: /<a href="\/privacy"( aria-current="page")?>Privacy<\/a>/.test(footer),
        codeSigning: /<a href="\/code-signing-policy"( aria-current="page")?>Code signing policy<\/a>/.test(footer),
      }).toEqual({
        file,
        imprint: true,
        privacy: true,
        codeSigning: true,
      });
    }
    expect(pageHtml('../imprint.html')).toContain('<a href="/imprint" aria-current="page">Imprint</a>');
    expect(pageHtml('../privacy.html')).toContain('<a href="/privacy" aria-current="page">Privacy</a>');
    expect(pageHtml('../code-signing-policy.html')).toContain('<a href="/code-signing-policy" aria-current="page">Code signing policy</a>');
  });

  // The code signing policy (D-52): it names Certum, the publisher Windows shows and the roles; the home page's download
  // section links it.
  it('has a code signing policy that names the certificate, the publisher and the roles', () => {
    const policy = pageHtml('../code-signing-policy.html').replace(/\s+/g, ' ');
    expect(policy).toContain('<a href="https://www.certum.eu">Certum</a>');
    expect(policy).toContain('"Open Source Developer Till Jonathan Wolff"');
    expect(policy).toContain('Approvers:');
    expect(policy).not.toMatch(/SignPath|not signed yet/);
    expect(policy).toContain('<a href="/privacy">privacy policy</a>');
    const downloadSection = /<section id="download"[\s\S]*?<\/section>/.exec(indexHtml)?.[0].replace(/\s+/g, ' ') ?? '';
    expect(downloadSection).toContain('signed with an open source code signing certificate from Certum');
    expect(downloadSection).not.toMatch(/SignPath|not signed yet/);
    expect(downloadSection).toContain('<a href="/code-signing-policy">code signing policy</a>');
  });

  it('names the media owner and a contact in the imprint and the privacy policy (MedienG section 25, GDPR Article 13)', () => {
    for (const file of ['../imprint.html', '../privacy.html']) {
      const address = /<address class="legal__address">([\s\S]*?)<\/address>/.exec(pageHtml(file))?.[1] ?? '';
      expect(address).toContain('Till Wolff');
      expect(address).toContain('Vienna, Austria');
      expect(address).toContain('<a href="mailto:contact@gitedit.md">contact@gitedit.md</a>');
    }
  });

  it('claims the GitEdit.md logo on the imprint, which no longer credits the Git logo: the mark is our own (D-44)', () => {
    const credits = /<section class="legal__section" id="credits"[\s\S]*?<\/section>/.exec(pageHtml('../imprint.html'))?.[0] ?? '';
    expect(credits).toContain('The GitEdit.md logo, and the texts');
    expect(credits).toContain(
      'Git and the Git logo are either registered trademarks or trademarks of Software Freedom Conservancy, Inc., corporate home of the Git Project,',
    );
    expect(credits).toContain('draw.io is a registered trademark of JGraph Ltd.');
    expect(credits).not.toContain('Jason Long');
    expect(credits).not.toContain('creativecommons.org');
  });

  it('shows the GitEdit.md mark in every header and footer, the same path as the favicon and @gitedit/ui (D-44)', () => {
    const favicon = readFileSync(new URL('../public/favicon.svg', import.meta.url), 'utf8');
    const mark = /<path d="([^"]+)"/.exec(favicon)?.[1] ?? '';
    expect(mark.startsWith('M7 1.5L15.5 1.5')).toBe(true);
    for (const page of ['../index.html', '../ai.html', '../release-notes.html', '../404.html', '../imprint.html', '../privacy.html']) {
      const html = pageHtml(page);
      expect({ page, marks: html.split(`d="${mark}"`).length - 1 }).toEqual({ page, marks: 2 });
      expect({ page, oldMark: html.includes('M23.546 10.93') }).toEqual({ page, oldMark: false });
    }
  });

  it('names every party and host the website and the app send personal data to, and the real log retention', () => {
    const privacy = pageHtml('../privacy.html');
    // The website: Railway hosts it (logs kept in the USA for 90 days), Cloudflare proxies gitedit.md.
    expect(privacy).toContain('Railway Corporation');
    expect(privacy).toContain('Cloudflare, Inc.');
    expect(privacy).toContain('after 90 days at the latest');
    // No log kept for 30 days (the AI activity the app keeps on the computer for 30 days is not a log of ours).
    expect(privacy).not.toMatch(/\blogs?\b[^.]*30 days/);
    // The app: update checks (to the Railway host, without an installation id), remote images, link checks,
    // dictionaries (jsDelivr) and the AI helper programs (npm registry).
    for (const host of ['website-production-1a7d.up.railway.app', 'cdn.jsdelivr.net', 'registry.npmjs.org']) expect(privacy).toContain(host);
    expect(privacy).toContain('no ID of your installation');
    // The email services behind contact@gitedit.md: forwarding, mailbox and sending.
    for (const name of ['Cloudflare, Inc.', 'Google Ireland Limited', 'Brevo SAS']) expect(privacy.slice(privacy.indexOf('id="email"'))).toContain(name);
    expect(privacy).toContain('Images from other websites');
    expect(privacy).toContain('Check links to other websites');
  });

  it('describes a website without cookies, analytics or third-party resources, as the CSP enforces', () => {
    const privacy = pageHtml('../privacy.html');
    expect(privacy).toContain('sets no cookies');
    // The only usage numbers: daily totals from Cloudflare's request statistics, nothing per visitor.
    expect(privacy).toContain('daily totals of page views, visits and downloads, taken from Cloudflare’s request statistics');
    expect(privacy).toContain('<h3>Statistics</h3>');
    for (const file of PAGES) {
      // Only the page's own stylesheet and module: nothing that the privacy policy would have to name.
      // The canonical link names the page's own address and loads nothing.
      const external = [...pageHtml(file).matchAll(/<(?:link|script|img|source)\b[^>]*\b(?:href|src|srcset)="(https?:)?\/\//g)].filter(
        ([tag]) => !tag.startsWith('<link rel="canonical" '),
      );
      expect({ file, external: external.length }).toEqual({ file, external: 0 });
    }
  });

  it('shows every product screenshot in a light and a dark version', () => {
    const html = PAGES.map(pageHtml).join('\n');
    const names = [...new Set([...html.matchAll(/\/screenshots\/([a-z-]+)-(?:light|dark)\.webp/g)].map(([, name]) => name))];
    expect(names).toContain('ai-chat');
    for (const name of names) {
      for (const scheme of ['light', 'dark']) {
        expect(existsSync(new URL(`../public/screenshots/${name}-${scheme}.webp`, import.meta.url)), `${name}-${scheme}.webp`).toBe(true);
      }
    }
  });

  it("gives every page the published builds, so the download buttons can start the visitor's download", () => {
    const config = { ...DEFAULT_SITE_CONFIG, downloads: { windows: { version: '0.2.0', size: 1 }, 'linux-rpm': { version: '0.2.0', size: 1 } } };
    for (const file of PAGES) {
      const html = renderIndexHtml(readFileSync(new URL(file, import.meta.url), 'utf8'), config);
      expect(html).not.toMatch(/%GITEDIT_[A-Z_]+%/);
      expect(html).toContain('<body data-download-base="/download/" data-published-downloads="windows linux-rpm">');
      expect(html).toContain('<script type="module" src="./src/main.ts"></script>');
      // The header button; without script (or without a build for the device) it leads to the download list.
      expect(html).toMatch(/<a class="button button--small button--primary site-header__download" href="\/?#download" data-primary-download\n/);
    }
    const releaseNotes = readFileSync(new URL('../release-notes.html', import.meta.url), 'utf8');
    expect(releaseNotes).toContain('<a class="button button--primary" href="/#download" data-primary-download>Download the latest version</a>');
  });

  it('links the AI page from the header of every page, between One history and Coming soon, and from every footer', () => {
    for (const file of PAGES) {
      const html = pageHtml(file);
      const nav = /<ul class="site-nav">([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? '';
      const footer = /<ul class="site-footer__links">[\s\S]*?<\/ul>/.exec(html)?.[0] ?? '';
      // The file name is part of what is compared, so a failure says which page it is.
      expect({ file, nav: [...nav.matchAll(/>([^<>]+)<\/a>/g)].map(([, label]) => label), footerLinksAi: footer.includes('<a href="/ai">AI</a>') }).toEqual({
        file,
        nav: ['Features', 'One history', 'AI', 'Coming soon', 'Release notes', 'GitHub'],
        footerLinksAi: true,
      });
    }
    expect(pageHtml('../ai.html')).toContain('<a href="/ai" aria-current="page">AI</a>');
  });

  it('shows AI as available, and only what is not built yet as coming soon (D-34)', () => {
    const ai = /<section id="ai"[\s\S]*?<\/section>/.exec(indexHtml)?.[0] ?? '';
    const soon = /<section id="soon"[\s\S]*?<\/section>/.exec(indexHtml)?.[0] ?? '';
    expect(ai).toContain('href="/ai"');
    expect(ai).not.toMatch(/coming soon/i);
    expect(soon).not.toMatch(/\bAI\b|assistant|MCP/);
    // On the AI page, only Next for AI is marked coming soon.
    const page = pageHtml('../ai.html');
    const next = /<section id="ai-soon"[\s\S]*?<\/section>/.exec(page)?.[0] ?? '';
    expect(next).toContain('class="soon"');
    expect(page.replace(next, '')).not.toContain('class="soon');
  });

  it('escapes URLs for attributes', () => {
    const html = renderIndexHtml('<a href="%GITEDIT_WEB_APP_URL%">', { ...DEFAULT_SITE_CONFIG, webAppUrl: 'https://x.example/?a=1&b="2"' });
    expect(html).toBe('<a href="https://x.example/?a=1&amp;b=&quot;2&quot;">');
  });
});

describe('publishedDownloadIds', () => {
  it('lists the published builds in page order, and every build without a manifest (dev)', () => {
    const build = { version: '0.2.0', size: 1 };
    expect(publishedDownloadIds(null)).toEqual([...DOWNLOAD_IDS]);
    expect(publishedDownloadIds({ 'linux-deb': build, windows: build })).toEqual(['windows', 'linux-deb']);
    expect(publishedDownloadIds({})).toEqual([]);
  });
});

describe('describeAvailability', () => {
  const build = { version: '0.2.0', size: 1 };

  it('names every system without a manifest (dev) and once all are published', () => {
    expect(describeAvailability(null)).toBe('Windows, macOS and Linux');
    expect(describeAvailability({ windows: build, 'macos-x64': build, 'linux-rpm': build })).toBe('Windows, macOS and Linux');
  });

  it('says which systems are published now and which are soon', () => {
    expect(describeAvailability({ windows: build })).toBe('Windows now, macOS and Linux soon');
    expect(describeAvailability({ windows: build, 'macos-arm64': build })).toBe('Windows and macOS now, Linux soon');
    expect(describeAvailability({ 'linux-deb': build })).toBe('Linux now, Windows and macOS soon');
    expect(describeAvailability({})).toBe('Windows, macOS and Linux soon');
  });
});

describe('search engines and link previews', () => {
  const SITE = 'https://gitedit.md';
  /** The pages search engines index, with the address nginx serves them at (nginx.conf). */
  const INDEXED = {
    '../index.html': '/',
    '../ai.html': '/ai',
    '../release-notes.html': '/release-notes',
    '../imprint.html': '/imprint',
    '../privacy.html': '/privacy',
    '../code-signing-policy.html': '/code-signing-policy',
  };
  const publicFile = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url));
  const meta = (html: string, attribute: 'name' | 'property', key: string) =>
    [...html.matchAll(new RegExp(`<meta\\s+${attribute}="${key}"\\s+content="([^"]*)"\\s*/>`, 'g'))].map(([, content]) => content);

  it('lists every page except the 404 page', () => {
    expect([...Object.keys(INDEXED), '../404.html'].sort()).toEqual([...PAGES].sort());
  });

  it('gives every indexed page its canonical address, title, description and preview image', () => {
    for (const [file, path] of Object.entries(INDEXED)) {
      const html = pageHtml(file);
      const title = html.match(/<title>([^<]*)<\/title>/)?.[1];
      const description = html.match(/<meta\s+name="description"\s+content="([^"]*)"\s*\/>/)?.[1];
      expect({ file, canonical: [...html.matchAll(/<link rel="canonical" href="([^"]*)" \/>/g)].map(([, href]) => href) }).toEqual({
        file,
        canonical: [SITE + path],
      });
      expect({ file, robots: meta(html, 'name', 'robots') }).toEqual({ file, robots: [] });
      expect({ file, titleLength: (title?.length ?? 0) <= 60, descriptionLength: (description?.length ?? 0) <= 160 }).toEqual({
        file,
        titleLength: true,
        descriptionLength: true,
      });
      expect({
        file,
        og: {
          type: meta(html, 'property', 'og:type'),
          siteName: meta(html, 'property', 'og:site_name'),
          title: meta(html, 'property', 'og:title'),
          description: meta(html, 'property', 'og:description'),
          url: meta(html, 'property', 'og:url'),
          image: meta(html, 'property', 'og:image'),
          card: meta(html, 'name', 'twitter:card'),
        },
      }).toEqual({
        file,
        og: {
          type: ['website'],
          siteName: ['GitEdit.md'],
          title: [title],
          description: [description],
          url: [SITE + path],
          image: [`${SITE}/og-image.png`],
          card: ['summary_large_image'],
        },
      });
    }
  });

  it('keeps the 404 page out of the index', () => {
    const notFound = pageHtml('../404.html');
    expect(notFound).toContain('<meta name="robots" content="noindex" />');
    expect(notFound).not.toContain('rel="canonical"');
  });

  it('lists the indexed pages in the sitemap, which robots.txt names', () => {
    const sitemap = publicFile('sitemap.xml').toString('utf8');
    expect([...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, loc]) => loc)).toEqual(Object.values(INDEXED).map((path) => SITE + path));
    const robots = publicFile('robots.txt').toString('utf8');
    expect(robots).toContain(`Sitemap: ${SITE}/sitemap.xml`);
    // The download and updater redirects lead to installers in the bucket, which crawlers should not fetch.
    expect(robots).toMatch(/^User-agent: \*\nDisallow: \/download\/\nDisallow: \/updates\/$/m);
    expect(robots).not.toMatch(/^Disallow: \/$/m);
  });

  it('ships the preview image as a 1200 x 630 PNG', () => {
    const png = publicFile('og-image.png');
    expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  });
});

describe('nginxSecurityHeaders', () => {
  const headers = new Map(nginxSecurityHeaders(readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8')));

  it('reads the security headers nginx.conf sends, which vite preview sends too (the smoke test)', () => {
    expect([...headers.keys()]).toEqual(
      expect.arrayContaining(['Content-Security-Policy', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Cross-Origin-Opener-Policy']),
    );
    // Cache-Control's value is an nginx variable: left out.
    expect(headers.has('Cache-Control')).toBe(false);
  });

  it('lets the page load its bundled fonts and nothing from other servers', () => {
    const csp = headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("require-trusted-types-for 'script'");
  });

  it('ignores headers inside location blocks', () => {
    const conf = 'server {\n  add_header A "1" always;\n  add_header B $b always;\n  location / {\n    add_header C "3" always;\n  }\n}\n';
    expect(nginxSecurityHeaders(conf)).toEqual([['A', '1']]);
  });
});
