/**
 * Demo execution: types and the message protocol.
 *
 * The pipeline is the same for every language:
 *
 *   DemoDefinition -> runtime adapter -> artifact -> input -> isolate -> events
 *
 * Adding a language means adding one adapter and one registry entry. Nothing
 * about a specific demo is hard-coded into the runner.
 *
 * Where code actually executes
 * ----------------------------
 * Two isolates, chosen by whether the code being run is ours or the user's:
 *
 *   trusted WASM (C/C++)  -> a Web Worker on this origin. We compiled the
 *                            artifact; the risk is a runaway loop, which
 *                            `worker.terminate()` handles cleanly off the
 *                            main thread.
 *
 *   user code (JS/TS/Py)  -> a sandboxed <iframe>. `allow-scripts` without
 *                            `allow-same-origin` gives it an opaque origin, so
 *                            it cannot read this site's cookies, storage, or
 *                            make credentialed same-origin requests. A runaway
 *                            loop freezes only the iframe, and the parent kills
 *                            it by removing the element.
 *
 * A Web Worker cannot be created from an opaque origin, which is why user code
 * does not get one by default. Setting `sandboxOrigin` to a genuinely separate
 * origin lifts that restriction — see docs/DEMOS.md.
 *
 * Nothing is ever executed on a Cloudflare Worker. The runner has no network
 * path that could send source code to the server.
 */

export type RuntimeKind = 'wasi' | 'python' | 'javascript' | 'typescript';

/** Where a given runtime is allowed to execute. */
export const ISOLATE_FOR_RUNTIME: Readonly<Record<RuntimeKind, 'worker' | 'sandbox'>> = {
  wasi: 'worker',
  python: 'sandbox',
  javascript: 'sandbox',
  typescript: 'sandbox',
};

export interface DemoArtifact {
  /** Root-relative URL of the precompiled `.wasm`. */
  readonly url: string;
  /** Uncompressed size, shown in the UI before the download starts. */
  readonly bytes: number;
  /** Lowercase hex SHA-256, verified after fetch. Emitted by the build. */
  readonly sha256?: string;
}

export interface DemoSource {
  /** Language id for the label and for the transpiler, when one is needed. */
  readonly language: 'c' | 'cpp' | 'python' | 'javascript' | 'typescript';
  readonly code: string;
  /** False pins the source read-only — used when the artifact is precompiled. */
  readonly editable: boolean;
  /** Shown above the editor when the relationship to the artifact needs saying. */
  readonly note?: string;
}

/**
 * The subset the runner needs to execute something.
 *
 * Split out from `DemoDefinition` on purpose. The browser-side panel builds
 * one of these from `data-` attributes on the rendered element rather than
 * importing the registry, which keeps every demo's source — the bulk of
 * src/config/demos.ts — out of the JavaScript bundle. Adding a tenth demo
 * therefore costs zero bytes of script.
 */
export interface RunnableDemo {
  readonly id: string;
  readonly runtime: RuntimeKind;
  /** Required for `wasi`; ignored otherwise. */
  readonly artifact?: DemoArtifact;
  /** argv passed to a WASI `main`, after argv[0]. */
  readonly args?: readonly string[];
  /** Piped to the program's stdin. */
  readonly stdin?: string;
  /** Wall-clock ceiling. The isolate is destroyed when this elapses. */
  readonly timeoutMs: number;
  /** Output past this is dropped, so a `while(1) print()` cannot exhaust memory. */
  readonly maxOutputBytes: number;
}

export interface DemoDefinition extends RunnableDemo {
  readonly title: string;
  readonly blurb: string;
  readonly source: DemoSource;
  /** Approximate weight of the runtime download, for the UI warning. */
  readonly runtimeWeight?: 'none' | 'small' | 'large';
}

// ------------------------------------------------------------- run protocol

export interface RunInput {
  readonly source: string;
  readonly args: readonly string[];
  readonly stdin: string;
}

export interface RunRequest {
  readonly type: 'run';
  readonly runId: string;
  readonly runtime: RuntimeKind;
  readonly artifact?: DemoArtifact;
  readonly input: RunInput;
  readonly maxOutputBytes: number;
  /** Base URL the isolate should load a heavy runtime from. */
  readonly runtimeBaseUrl?: string;
}

export interface AbortRequest {
  readonly type: 'abort';
  readonly runId: string;
}

export type IsolateCommand = RunRequest | AbortRequest;

export type RunPhase = 'queued' | 'fetching' | 'instantiating' | 'compiling' | 'running';

export type RunEvent =
  | { readonly type: 'status'; readonly runId: string; readonly phase: RunPhase; readonly detail?: string }
  | { readonly type: 'progress'; readonly runId: string; readonly loaded: number; readonly total: number }
  | { readonly type: 'stdout'; readonly runId: string; readonly chunk: string }
  | { readonly type: 'stderr'; readonly runId: string; readonly chunk: string }
  | { readonly type: 'done'; readonly runId: string; readonly exitCode: number; readonly durationMs: number }
  | { readonly type: 'failed'; readonly runId: string; readonly message: string }
  /** Sent once by the sandbox document when it is ready for commands. */
  | { readonly type: 'ready'; readonly runId: '' };

export interface RunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly truncated: boolean;
  /** Set when the isolate was destroyed by the timeout rather than exiting. */
  readonly timedOut: boolean;
}

/** Narrow an untrusted `postMessage` payload before acting on it. */
export function isRunEvent(value: unknown): value is RunEvent {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.type !== 'string' || typeof v.runId !== 'string') return false;
  return ['status', 'progress', 'stdout', 'stderr', 'done', 'failed', 'ready'].includes(v.type);
}
