// Types for release-channels.mjs (a plain Node module, run by scripts/package.mjs) for the tests and `tsc`.

import type { ReleaseChannel } from '../src/shared/constants';

export declare const CHANNELS: readonly ReleaseChannel[];
export declare const BETA_VERSION: RegExp;
export declare const PRODUCT_NAMES: Readonly<Record<ReleaseChannel, string>>;

/** The part of electron-builder's configuration a channel overrides. */
export interface ChannelBuilderConfig {
  readonly appId: string;
  readonly productName?: string;
  readonly extraMetadata?: { readonly name: string; readonly version: string };
  readonly publish?: { readonly channel: string };
  readonly win?: { readonly icon: string };
  readonly mac?: { readonly icon: string };
  readonly linux?: { readonly icon: string };
  readonly nsis?: { readonly artifactName: string };
  readonly dmg?: { readonly artifactName: string };
  readonly deb?: { readonly artifactName: string };
  readonly rpm?: { readonly artifactName: string };
}

export declare function builderConfig(channel: string, version: string | undefined, packageVersion: string): ChannelBuilderConfig;
export declare function updateInfoFiles(channel: ReleaseChannel): readonly [windows: string, linux: string];
