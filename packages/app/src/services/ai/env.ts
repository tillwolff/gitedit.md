import type {
  AccountProviderKind,
  ConnectionTest,
  ImageData,
  KeyProviderKind,
  ModelInfo,
  ModelRequest,
  ModelStreamEvent,
  ProviderConfig,
  ShapeInfo,
  TokenProviderKind,
  ToolResultContent,
} from '@gitedit/ai';
import type { EventSource } from '@gitedit/platform';
import type { Problem } from '@gitedit/checks';
import type { DiagramFormat } from '@gitedit/drawio';
import type { AiAccess, AiAccountView, AiKeyView, RepoPath } from '../types';

/**
 * What the AI service needs from its shell, besides the other services (`services/ai/service.ts`). The real shell
 * implements it over the host, main and the workers (`real/ai.ts`), the mock in memory (`mock/ai.ts`).
 */
export interface AiEnvironment {
  readonly backend: AiBackend;
  /** App data on this computer (chat history, activity log, per-repository settings); never the repository. */
  readonly store: AiKeyValueStore;
  readonly files: AiRepoFiles;
  readonly media: AiMedia;
  readonly drawio: AiDrawio;
  readonly now: () => Date;
  readonly onError: (err: unknown) => void;
}

export interface AiKeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * The provider side (FR-AI-29, D-42): API keys, account logins and every request stay in the host process on desktop;
 * the renderer only gets the stream of events.
 */
export interface AiBackend {
  /**
   * The stored API key of a provider that uses one (each provider has its own), and GitHub Copilot's token, which the
   * user can enter instead of signing in (D-42): the shell hands it to the runtime, which then signs in with it.
   */
  key(provider: KeyProviderKind | TokenProviderKind): Promise<AiKeyView>;
  /** `endpoint`: the OpenAI-compatible endpoint the key is for; the desktop host sends it to no other server. */
  setKey(provider: KeyProviderKind | TokenProviderKind, key: string, o?: { readonly endpoint?: string }): Promise<AiKeyView>;
  removeKey(provider: KeyProviderKind | TokenProviderKind): Promise<AiKeyView>;
  /** Accounts of GitHub Copilot and Codex; `null` where the shell can not run them (web). */
  readonly accounts: AiAccountsBackend | null;
  /**
   * One streamed model request. Provider errors reject with `AUTH_REQUIRED` (no key, not signed in), `AUTH_FAILED`,
   * `NETWORK`, `TOO_LARGE`, `RATE_LIMITED` (after the retries the stream reported as `retry` events), `PERMISSION_DENIED`
   * (no plan or credit left), `CANCELLED`.
   */
  stream(config: ProviderConfig, request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  models(config: ProviderConfig): Promise<readonly ModelInfo[]>;
  test(config: ProviderConfig): Promise<ConnectionTest>;
  /** A chat was deleted: what the providers keep for its conversation (GitHub Copilot and Codex sessions) goes too. */
  forget?(session: string): void;
  /** MCP (desktop only); `null` where the shell cannot serve MCP clients. */
  readonly mcp: AiMcpBackend | null;
}

/**
 * Signing in to GitHub Copilot and Codex with the user's own account (D-42). The vendor's runtime runs the sign-in and
 * keeps the login; GitEdit never sees a password or token.
 */
export interface AiAccountsBackend {
  account(provider: AccountProviderKind): Promise<AiAccountView>;
  /**
   * Starts signing in: `onProgress` gets the account while it waits (`signing-in` with the page to open and a code);
   * resolves with the signed-in account. `CANCELLED` (the signal), `AUTH_FAILED`, `UNSUPPORTED`.
   */
  signIn(provider: AccountProviderKind, o: { readonly signal: AbortSignal; readonly onProgress: (account: AiAccountView) => void }): Promise<AiAccountView>;
  signOut(provider: AccountProviderKind): Promise<AiAccountView>;
}

/** This window's repository as the MCP server offers it (FR-AI-35, FR-AI-37). */
export interface McpWindowState {
  readonly repository: { readonly name: string; readonly absPath: string; readonly docsRoots: readonly string[] };
  /** `off` when "Use AI features" is off or the access level is Off: no tools for this repository. */
  readonly access: AiAccess;
  readonly wholeRepository: boolean;
  /** Clients the user allowed for this repository (FR-AI-36). */
  readonly approvals: readonly string[];
}

export type McpBackendEvent =
  /** Clients connected to this window's repository right now, with when they connected. */
  | { readonly type: 'clients'; readonly clients: readonly { readonly name: string; readonly since: string }[] }
  /** A client asks for the first time: "Allow …?" (AiMcpApprove board). */
  | { readonly type: 'approval-request'; readonly id: string; readonly client: string }
  | { readonly type: 'approval-cancelled'; readonly id: string };

/** A request of an MCP client that this window answers (FR-AI-35, FR-AI-40). */
export type McpRequest =
  | { readonly kind: 'tool'; readonly client: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  /** `resources/list`: the pages as `gitedit://page/<path>`. */
  | { readonly kind: 'resources'; readonly client: string }
  /** `resources/read` of `gitedit://page/<path>`. */
  | { readonly kind: 'resource'; readonly client: string; readonly path: RepoPath };

export type McpResponse =
  | { readonly kind: 'tool'; readonly content: readonly ToolResultContent[]; readonly isError: boolean }
  | { readonly kind: 'resources'; readonly resources: readonly { readonly path: RepoPath; readonly title: string; readonly description: string | null }[] }
  | { readonly kind: 'resource'; readonly path: RepoPath; readonly text: string };

export interface AiMcpBackend {
  /** The command clients start (`GitEdit.md.exe --mcp`), for "Connect your tools". */
  command(): Promise<{ readonly path: string; readonly args: readonly string[] } | null>;
  /** Tells the server what this window offers (`null`: no repository); clients learn that the tool list changed. */
  publish(state: McpWindowState | null): void;
  readonly events: EventSource<McpBackendEvent>;
  answer(id: string, allow: boolean): Promise<void>;
  /** Ends a client's connection to this window's repository. */
  disconnect(client: string): Promise<void>;
  /** Answers the requests of MCP clients for this window (one handler). */
  serve(handler: (request: McpRequest, signal: AbortSignal) => Promise<McpResponse>): void;
}

/** One link of a page (get_page_info, FR-AI-17). */
export interface AiPageLink {
  readonly href: string;
  /** The page, folder or file it points to, or the URL. */
  readonly target: string;
  readonly kind: 'page' | 'anchor' | 'asset' | 'folder' | 'external' | 'other';
  readonly broken: boolean;
  /** 1-based line. */
  readonly line: number;
}

/** File access the tools need beyond the services (FR-AI-17, FR-AI-20). Paths are repository-relative. */
export interface AiRepoFiles {
  /** The page's outgoing links (in its current text) and the pages linking to it (link index). */
  pageLinks(path: RepoPath, text: string): Promise<{ readonly links: readonly AiPageLink[]; readonly backlinks: readonly RepoPath[] }>;
  /** Pages that use an asset (images, links). */
  assetUsers(path: RepoPath): Promise<readonly RepoPath[]>;
  /** The text of a file at a revision (commit, branch, tag; `null`: not there or not text). */
  revisionText(path: RepoPath, rev: string): Promise<string | null>;
  /** Every file below `folder` that git does not ignore (`.git` never; symbolic links resolved inside the repository). */
  listFiles(folder: RepoPath): Promise<readonly { readonly path: RepoPath; readonly size: number }[]>;
  /**
   * Every file on disk below `folder`, as the workspace delete of the folder walks it: also the files `listFiles` leaves
   * out (git ignores them, or they belong to another repository). The tools only count those, never name them to AI
   * (FR-AI-11).
   */
  filesOnDisk(folder: RepoPath): Promise<readonly RepoPath[]>;
  /** A file's bytes; `NOT_FOUND`, `PERMISSION_DENIED` (ignored by git, or a link leaving the repository). */
  readFile(path: RepoPath): Promise<Uint8Array>;
  /**
   * Refuses (`PERMISSION_DENIED`) a page or diagram AI is about to read or change through the workspace when its path is
   * another name for another file (a link or junction) or git ignores it, as `readFile` does (FR-AI-11).
   */
  checkPath(path: RepoPath): Promise<void>;
  /** Plain text search over the files git does not ignore (`git grep`). */
  searchFiles(
    query: string,
    o: { readonly folder: RepoPath | null; readonly limit: number },
  ): Promise<readonly { readonly path: RepoPath; readonly line: number; readonly text: string }[]>;
  /** Checks one page's text without touching the Problems panel; links to other websites are never checked (FR-AI-18). */
  checkText(path: RepoPath, text: string): Promise<readonly Problem[]>;
  /** Files of the page templates folder (`.gitedit/templates`). */
  templates(): Promise<readonly { readonly name: string; readonly path: RepoPath }[]>;
  /**
   * New bytes for an existing file, as one undoable change (replace_asset, FR-AI-25). `NOT_FOUND`.
   */
  replaceFile(path: RepoPath, bytes: Uint8Array): Promise<void>;
}

/** Images and documents for the model (FR-AI-19). */
export interface AiMedia {
  /** Decodes an image and scales it down to fit `maxSide` (PNG or JPEG); `null` when it cannot be decoded. */
  image(bytes: Uint8Array, mime: string, maxSide: number): Promise<(ImageData & { readonly width: number; readonly height: number }) | null>;
  /** Renders SVG text to a PNG that fits `maxSide`; `null` when it cannot. */
  rasterizeSvg(svg: string, maxSide: number): Promise<ImageData | null>;
  /** The text of a PDF (best effort; `null` when none can be read). */
  pdfText(bytes: Uint8Array): Promise<string | null>;
}

/** draw.io for AI (FR-AI-26, FR-AI-42, FR-AI-43): the bundled draw.io, never diagrams.net. */
export interface AiDrawio {
  /** draw.io's reference for writing diagrams, bundled with the app. */
  reference(topic: 'xml' | 'style' | 'mermaid' | 'csv'): Promise<string>;
  /** Shapes of the bundled draw.io's libraries with their exact styles. */
  searchShapes(query: string, limit: number): Promise<readonly ShapeInfo[]>;
  /** Mermaid or CSV → `mxGraphModel` XML, converted by the bundled draw.io (hidden instance). */
  convert(source: { readonly mermaid: string } | { readonly csv: string }): Promise<string>;
  /**
   * One page's `mxGraphModel` XML that the agent wrote, made ready as draw.io's official MCP servers make theirs (D-43),
   * in the hidden instance: draw.io's clean-up and drawio-mcp's label passes on `cells` (every cell, and draw.io's whole
   * `normalizeModel`, for `null`). Rejects with `PARSE_ERROR` when draw.io can not read the XML, `INVALID_ARGUMENT` when
   * it is not one page's `mxGraphModel` and `TIMEOUT` after the time a load of the page may take; otherwise best effort:
   * what draw.io cannot prepare comes back as it was, and XML that needs nothing byte for byte.
   */
  prepare(modelXml: string, cells: readonly string[] | null): Promise<string>;
  /**
   * Lays out one page's `mxGraphModel` XML with the bundled draw.io (ELK presets `verticalFlow` / `horizontalFlow`,
   * `libavoid` edge routing, in this order) and returns the new model XML.
   */
  layout(modelXml: string, specs: readonly string[]): Promise<string>;
  /**
   * Loads diagram XML in the hidden draw.io instance and returns what the diagram editor writes: draw.io's own
   * (uncompressed) XML and, for `.drawio.svg` / `.drawio.png`, the image of page `imagePage` (FR-DIO-02, FR-DIO-07).
   */
  render(xml: string, format: DiagramFormat, imagePage: number): Promise<{ readonly xml: string; readonly image?: string | Uint8Array }>;
}
