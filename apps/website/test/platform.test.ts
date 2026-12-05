import { describe, expect, it } from 'vitest';
import { detectPlatform, recommendDownload, type PlatformHints } from '../src/platform';

const UA = {
  chromeWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  firefoxWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:143.0) Gecko/20100101 Firefox/143.0',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  firefoxUbuntu: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0',
  firefoxFedora: 'Mozilla/5.0 (X11; Fedora; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0',
  firefoxLinuxArm: 'Mozilla/5.0 (X11; Linux aarch64; rv:143.0) Gecko/20100101 Firefox/143.0',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  chromeOs: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
};

const recommend = (hints: PlatformHints) => recommendDownload(detectPlatform(hints), hints.userAgent);

describe('detectPlatform', () => {
  it('uses client hints for OS and architecture when Chromium provides them', () => {
    const windowsOnArm = { userAgent: UA.chromeWindows, uaPlatform: 'Windows', architecture: 'arm', bitness: '64' };
    expect(detectPlatform(windowsOnArm)).toEqual({ os: 'windows', arch: 'arm64' });
    expect(detectPlatform({ userAgent: UA.safariMac, uaPlatform: 'macOS', architecture: 'x86', bitness: '64' })).toEqual({ os: 'macos', arch: 'x64' });
  });

  it('falls back to the user agent string without client hints', () => {
    expect(detectPlatform({ userAgent: UA.firefoxWindows })).toEqual({ os: 'windows', arch: null });
    expect(detectPlatform({ userAgent: UA.firefoxUbuntu })).toEqual({ os: 'linux', arch: 'x64' });
    expect(detectPlatform({ userAgent: UA.firefoxLinuxArm })).toEqual({ os: 'linux', arch: 'arm64' });
  });

  it('does not trust "Intel Mac OS X" for the architecture', () => {
    expect(detectPlatform({ userAgent: UA.safariMac, maxTouchPoints: 0 })).toEqual({ os: 'macos', arch: null });
  });

  it('reports no desktop OS for phones, tablets and ChromeOS', () => {
    expect(detectPlatform({ userAgent: UA.iphone })).toEqual({ os: null, arch: null });
    expect(detectPlatform({ userAgent: UA.android })).toEqual({ os: null, arch: null });
    expect(detectPlatform({ userAgent: UA.android, uaPlatform: 'Android' })).toEqual({ os: null, arch: null });
    expect(detectPlatform({ userAgent: UA.chromeOs, uaPlatform: 'Chrome OS' })).toEqual({ os: null, arch: null });
    // iPadOS Safari sends a Mac user agent; touch support gives it away.
    expect(detectPlatform({ userAgent: UA.safariMac, maxTouchPoints: 5 })).toEqual({ os: null, arch: null });
  });
});

describe('recommendDownload', () => {
  it('recommends the one Windows installer for every architecture', () => {
    expect(recommend({ userAgent: UA.firefoxWindows })).toBe('windows');
    expect(recommend({ userAgent: UA.chromeWindows, uaPlatform: 'Windows', architecture: 'arm', bitness: '64' })).toBe('windows');
  });

  it('recommends Apple silicon unless the browser reports an Intel Mac', () => {
    expect(recommend({ userAgent: UA.safariMac })).toBe('macos-arm64');
    expect(recommend({ userAgent: UA.safariMac, uaPlatform: 'macOS', architecture: 'arm', bitness: '64' })).toBe('macos-arm64');
    expect(recommend({ userAgent: UA.safariMac, uaPlatform: 'macOS', architecture: 'x86', bitness: '64' })).toBe('macos-x64');
  });

  it('picks .rpm for RPM distributions, .deb otherwise, and nothing for Linux on Arm', () => {
    expect(recommend({ userAgent: UA.firefoxUbuntu })).toBe('linux-deb');
    expect(recommend({ userAgent: UA.firefoxFedora })).toBe('linux-rpm');
    expect(recommend({ userAgent: UA.firefoxLinuxArm })).toBeNull();
  });

  it('recommends nothing on mobile', () => {
    expect(recommend({ userAgent: UA.iphone })).toBeNull();
    expect(recommend({ userAgent: UA.android })).toBeNull();
  });
});
