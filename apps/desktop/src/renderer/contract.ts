/**
 * Compile-time contract check (no runtime code): `@gitedit/app` talks to the host through its own structural copy of
 * the host API (`AppHostApi`, because the shared app must not import `@gitedit/platform-electron`). This file makes
 * `pnpm typecheck` fail when `HostApi` / `HostEvents` drift away from what the app relies on (and main's `UpdateState` from
 * the app's `UpdateView`, its `account-changed` from what the accounts service takes).
 */
import type { HostApi, HostEvents, MainEvents, UpdateState } from '@gitedit/platform-electron';
import type { AppHostApi, AppHostEvents } from '@gitedit/app/workers/core';
import type { AppAiHostApi, AppGitHostApi, RealAccountsApi } from '@gitedit/app/services/real';
import type { UpdateView } from '@gitedit/app/services';

type Assert<T extends true> = T;
type Satisfies<A, B> = [A] extends [B] ? true : false;

export type HostContractCheck = [
  Assert<Satisfies<HostApi, AppHostApi>>,
  Assert<Satisfies<HostApi, AppGitHostApi>>,
  Assert<Satisfies<HostApi, AppAiHostApi>>,
  Assert<Satisfies<HostEvents['fs-events'], AppHostEvents['fs-events']>>,
  Assert<Satisfies<HostEvents['repo-change'], AppHostEvents['repo-change']>>,
  Assert<Satisfies<HostEvents['task-progress'], AppHostEvents['task-progress']>>,
  Assert<Satisfies<HostEvents['git-program'], AppHostEvents['git-program']>>,
  Assert<Satisfies<UpdateState, UpdateView>>,
  Assert<Satisfies<MainEvents['update-state'], UpdateView>>,
  Assert<Satisfies<MainEvents['account-changed'], Parameters<Parameters<NonNullable<RealAccountsApi['onChange']>>[0]>[0]>>,
];
