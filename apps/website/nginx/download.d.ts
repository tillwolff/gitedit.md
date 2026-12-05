// Types for nginx/download.js (an njs module, so plain JavaScript) for the tests and `tsc`.

import type { DownloadId } from '../src/platform';

export interface PresignOptions {
  /** HTTP method the URL is valid for; `GET` by default. */
  readonly method?: 'GET' | 'PUT';
  /** `https://host`, the bucket's S3 endpoint (Railway: `ENDPOINT`). */
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly key: string;
  readonly now: Date;
  /** Validity in seconds. */
  readonly expires: number;
  /** Signed `response-content-disposition: attachment; filename="…"`, if set. */
  readonly filename?: string;
}

/** The subset of the njs request object the handler uses. */
export interface NjsRequest {
  readonly uri: string;
  readonly headersOut: Record<string, string>;
  return(status: number, body?: string): void;
  error(message: string): void;
}

/** A release channel (D-41): production (`x.y.z`) or the beta (`x.y.z-beta.n`, a separate app). */
export type ReleaseChannel = 'production' | 'beta';

export interface ChannelInfo {
  /** Where the channel's versions live in the bucket: `''` or `'beta/'`. */
  readonly prefix: string;
  /** How the visitor's file name starts, before the version. */
  readonly fileName: string;
  readonly version: RegExp;
  /** `{ "<download id>": ["<version>", ...] }`, newest first, written into the image by `pnpm ship`. */
  readonly versionsFile: string;
  /** The installer name per download, as electron-builder writes it. */
  readonly objects: Readonly<Record<DownloadId, string>>;
  /** electron-updater's update info files (`<channel>.yml`, `<channel>-linux.yml`) and the downloads each one lists. */
  readonly updateInfo: Readonly<Record<string, readonly DownloadId[]>>;
}

declare const download: {
  readonly CHANNELS: Readonly<Record<ReleaseChannel, ChannelInfo>>;
  /** The production installer names (`CHANNELS.production.objects`). */
  readonly OBJECTS: Readonly<Record<DownloadId, string>>;
  /**
   * `<prefix>v<version>/<file name>` in the bucket, the bare production file name without a version, `null` for
   * unknown platforms, versions that are not the channel's and unknown channels.
   */
  objectFor(platform: string, version?: unknown, channel?: string): string | null;
  /** `GitEdit-Installer-v<version><suffix>` (`GitEdit-Beta-Installer-v…`), the installer name without a valid version, `null` for unknown platforms. */
  fileNameFor(platform: string, version: unknown, channel?: string): string | null;
  presign(options: PresignOptions): Promise<string>;
  /** Handles `/download/[beta/]<platform>[/<version>]`; `versionsFile` defaults to the channel's in `/etc/nginx/njs/`. */
  redirect(r: NjsRequest, versionsFile?: string): Promise<void>;
  /** Handles `/updates/[beta/]v<version>/<installer>[.blockmap]` for electron-updater (D-35, D-41). */
  updateFile(r: NjsRequest, versionsFile?: string): Promise<void>;
  /** electron-builder's update info with every installer `url:` / `path:` pointing at `<prefix>v<version>/<installer>`. */
  updateInfoFor(yml: string, version: string, channel?: ReleaseChannel): string;
  /** The production update info files (`latest.yml`, `latest-linux.yml`; `CHANNELS.production.updateInfo`). */
  readonly UPDATE_CHANNELS: Readonly<Record<string, readonly DownloadId[]>>;
};

export default download;
