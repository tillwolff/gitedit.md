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

/** The Microsoft Store package's identity from Partner Center (D-53). */
export declare const STORE_IDENTITY: {
  readonly storeId: string;
  readonly identityName: string;
  readonly publisher: string;
  readonly publisherDisplayName: string;
};
export declare const STORE_ARTIFACT_NAME: string;
export declare const STORE_DESCRIPTION: string;
export declare const STORE_MAX_VERSION_TESTED: string;
export declare const STORE_EXCLUDED_FILES: string;
export declare const STORE_BUNDLE_NAME: string;
export declare function storeBundleVersion(version: string): string;

/** electron-builder's configuration of the Microsoft Store package (D-53). */
export interface StoreBuilderConfig {
  readonly appId: string;
  readonly publish: null;
  readonly extraMetadata: { readonly description: string };
  readonly files: readonly string[];
  readonly appx: {
    readonly identityName: string;
    readonly publisher: string;
    readonly publisherDisplayName: string;
    readonly applicationId: string;
    readonly displayName: string;
    readonly backgroundColor: string;
    readonly languages: readonly string[];
    readonly addAutoLaunchExtension: boolean;
    readonly maxVersionTested: string;
    readonly customExtensionsPath: string;
    readonly artifactName: string;
  };
}

export declare function storeConfig(): StoreBuilderConfig;
