/**
 * Runs inside the sandboxed iframe.
 *
 * What isolates this
 * ------------------
 * The parent embeds this document with `sandbox="allow-scripts"` and *without*
 * `allow-same-origin`. The result is an opaque origin: this context cannot
 * read the parent's DOM, cannot touch its cookies, localStorage or IndexedDB,
 * and any request it makes to the site's own origin is cross-origin and
 * uncredentialed. So `eval` here buys an attacker a box built for running
 * arbitrary code, with nothing in it.
 *
 * Why there is no Web Worker in here
 * ----------------------------------
 * A Web Worker cannot be constructed from an opaque origin — the script fetch
 * fails the same-origin check, and `blob:null/...` worker URLs are blocked too.
 * User code therefore runs on this frame's main thread. That is fine: this
 * frame is invisible and 1px, so blocking it blocks nothing the user can see,
 * and the parent kills a runaway by removing the iframe element.
 *
 * Set `sandboxOrigin` to a genuinely separate origin (see docs/DEMOS.md) and
 * workers become available, because the frame is then same-origin with itself.
 */

import type { IsolateCommand, RunEvent, RunRequest } from '../../shared/demos';
import { stripTypes } from './strip-types';

/**
 * The parent hands us a token in the URL fragment. Because this frame has an
 * opaque origin, `event.origin` on messages from the parent is the site's
 * origin but ours is "null" — we cannot verify the parent by origin alone, and
 * any frame that embeds us could post to us. Matching a token the embedder
 * knew means only our embedder can drive this isolate.
 */
const TOKEN = new URLSearchParams(location.hash.slice(1)).get('t') ?? '';

let parentPort: MessagePort | null = null;
let aborted = false;
/** The run in progress, so errors raised after it returned still reach its output. */
let currentRunId: string | null = null;

function post(event: RunEvent): void {
  parentPort?.postMessage(event);
}

/**
 * Wait for the parent to open a channel.
 *
 * The parent sends a MessagePort once. After that, possession of the port *is*
 * the capability, so subsequent messages need no origin checks — which is just
 * as well, because an opaque origin has nothing useful to check against.
 */
export function mountSandbox(): void {
  window.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { kind?: string; token?: string } | undefined;
    if (data?.kind !== 'connect' || data.token !== TOKEN) return;
    if (parentPort) return;

    parentPort = event.ports[0] ?? null;
    if (!parentPort) return;

    parentPort.onmessage = (message: MessageEvent<IsolateCommand>) => {
      const command = message.data;
      if (command?.type === 'abort') {
        aborted = true;
        return;
      }
      if (command?.type === 'run') void run(command);
    };

    post({ type: 'ready', runId: '' });
  });

  /*
   * Errors that escape the snippet after it returned — a throw inside a
   * setTimeout callback, an unawaited rejected promise. They never reach the
   * try/catch in run(), so without these listeners they vanish into a devtools
   * console belonging to a hidden frame. Reported as stderr of the current run.
   */
  window.addEventListener('error', (event) => {
    event.preventDefault();
    if (currentRunId) post({ type: 'stderr', runId: currentRunId, chunk: `Uncaught ${describeError(event.error ?? event.message)}
` });
  });
  window.addEventListener('unhandledrejection', (event) => {
    event.preventDefault();
    if (currentRunId) post({ type: 'stderr', runId: currentRunId, chunk: `Unhandled rejection: ${describeError(event.reason)}
` });
  });
}

// --------------------------------------------------------------------- run

async function run(request: RunRequest): Promise<void> {
  const { runId } = request;
  aborted = false;
  currentRunId = runId;
  const started = performance.now();

  let written = 0;
  let truncated = false;

  /** Replacement console. The real one would log to a devtools pane the user
   *  is not looking at; this streams back to the output pane they are. */
  const write = (stream: 'stdout' | 'stderr', parts: unknown[]): void => {
    if (truncated) return;
    const text = `${parts.map(format).join(' ')}\n`;
    written += text.length;
    if (written > request.maxOutputBytes) {
      truncated = true;
      post({ type: 'stderr', runId, chunk: `\n[output truncated at ${request.maxOutputBytes} bytes]\n` });
      return;
    }
    post({ type: stream, runId, chunk: text });
  };

  const sandboxConsole = {
    log: (...args: unknown[]) => write('stdout', args),
    info: (...args: unknown[]) => write('stdout', args),
    debug: (...args: unknown[]) => write('stdout', args),
    warn: (...args: unknown[]) => write('stderr', args),
    error: (...args: unknown[]) => write('stderr', args),
    table: (...args: unknown[]) => write('stdout', args),
  };

  try {
    if (request.runtime === 'python') {
      await runPython(request, sandboxConsole, started);
      return;
    }

    let source = request.input.source;

    if (request.runtime === 'typescript') {
      post({ type: 'status', runId, phase: 'compiling' });
      source = stripTypes(source);
    }

    post({ type: 'status', runId, phase: 'running' });

    /*
     * `AsyncFunction` rather than `eval`.
     *
     * It gives the snippet its own scope instead of leaking bindings into this
     * frame, and it makes top-level `await` work, which matters because half
     * the interesting demos are asynchronous. Shadowing `window`, `parent`,
     * `top` and `fetch` as parameters is defence in depth, not the isolation —
     * the opaque origin is. It mainly stops an accidental `parent.postMessage`
     * from confusing the runner.
     */
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...args: unknown[]) => Promise<unknown>;

    const fn = new AsyncFunction(
      'console',
      'window',
      'parent',
      'top',
      'self',
      'globalThis',
      'document',
      `"use strict";\n${source}\n`
    );

    const result = await fn(sandboxConsole, undefined, undefined, undefined, undefined, undefined, undefined);

    if (result !== undefined) write('stdout', [result]);
    post({ type: 'done', runId, exitCode: 0, durationMs: Math.round(performance.now() - started) });
  } catch (error) {
    post({ type: 'failed', runId, message: describeError(error) });
  }
}

/**
 * Describe anything user code threw, without throwing.
 *
 * User code can throw values whose own conversion throws:
 * `throw Object.create(null)` makes `String(error)` raise a TypeError, and an
 * object with a throwing `name` getter breaks the template literal. If the
 * describer throws inside a catch block, the run never reports failing and
 * sits there until the timeout.
 */
function describeError(error: unknown): string {
  try {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return format(error);
  } catch {
    return 'an exception that could not be displayed';
  }
}

// ------------------------------------------------------------------ python

interface PyodideApi {
  runPythonAsync(code: string): Promise<unknown>;
  setStdout(options: { batched: (text: string) => void }): void;
  setStderr(options: { batched: (text: string) => void }): void;
}

let pyodide: PyodideApi | null = null;

/**
 * Pyodide, loaded on first use and cached for the life of the frame.
 *
 * It is roughly 10 MB. Nothing else on the site can pull it in: it is fetched
 * here, inside a frame that only exists on a demo page, only after the user
 * presses Run. That is the entire reason the Python runtime is not a line item
 * in the performance budget.
 */
async function loadPyodide(
  baseUrl: string,
  onStatus: (detail: string) => void
): Promise<PyodideApi> {
  if (pyodide) return pyodide;

  onStatus('downloading the Python runtime (~10 MB, cached afterwards)');

  const globalScope = globalThis as unknown as {
    loadPyodide?: (options: { indexURL: string }) => Promise<PyodideApi>;
  };

  if (!globalScope.loadPyodide) {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('pyodide.js', baseUrl).href;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('failed to load the Python runtime'));
      document.head.append(script);
    });
  }

  if (!globalScope.loadPyodide) throw new Error('Python runtime did not initialise');

  onStatus('initialising the interpreter');
  pyodide = await globalScope.loadPyodide({ indexURL: baseUrl });
  return pyodide;
}

async function runPython(
  request: RunRequest,
  sandboxConsole: { log: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
  started: number
): Promise<void> {
  const { runId } = request;
  const baseUrl = request.runtimeBaseUrl;
  if (!baseUrl) {
    post({ type: 'failed', runId, message: 'No Python runtime URL configured.' });
    return;
  }

  post({ type: 'status', runId, phase: 'fetching', detail: 'Python runtime' });

  const py = await loadPyodide(baseUrl, (detail) =>
    post({ type: 'status', runId, phase: 'fetching', detail })
  );

  if (aborted) return;

  py.setStdout({ batched: (text) => post({ type: 'stdout', runId, chunk: `${text}\n` }) });
  py.setStderr({ batched: (text) => post({ type: 'stderr', runId, chunk: `${text}\n` }) });

  post({ type: 'status', runId, phase: 'running' });

  try {
    await py.runPythonAsync(request.input.source);
    post({ type: 'done', runId, exitCode: 0, durationMs: Math.round(performance.now() - started) });
  } catch (error) {
    // Pyodide surfaces the full Python traceback in the message, which is
    // exactly what someone debugging their own snippet wants to see.
    post({ type: 'failed', runId, message: error instanceof Error ? safe(() => error.message) : describeError(error) });
  }
}

const safe = (read: () => string): string => {
  try {
    return read();
  } catch {
    return 'an exception that could not be displayed';
  }
};

// ----------------------------------------------------------------- helpers

/** Console-like formatting without pulling in a serialiser. */
function format(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'function') return `[Function: ${value.name || 'anonymous'}]`;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value, replacer, 2) ?? String(value);
  } catch {
    // Circular, or holding a throwing getter. String() can throw as well
    // (an object with no prototype has no toString), hence the last resort.
    try {
      return String(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
}

function replacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return `${value}n`;
  if (value instanceof Map) return Object.fromEntries(value);
  if (value instanceof Set) return [...value];
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>);
  return value;
}
