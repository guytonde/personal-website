/**
 * Demo runner — the parent side.
 *
 * Owns the lifecycle: pick an isolate, start it, stream events back, enforce
 * the timeout, and destroy it afterwards. The timeout is the important part.
 * Neither WebAssembly nor a JavaScript event loop can be preempted from
 * outside, so "stop after 5 seconds" has exactly one implementation:
 * `worker.terminate()` or `iframe.remove()`. Everything else is cooperative,
 * and a `while (true) {}` does not cooperate.
 *
 * Nothing here ever sends source code to a server. There is no network call in
 * this module beyond fetching our own precompiled artifacts.
 */

import {
  ISOLATE_FOR_RUNTIME,
  isRunEvent,
  type RunEvent,
  type RunnableDemo,
  type RunRequest,
  type RunResult,
} from '../../shared/demos';

export interface RunHandle {
  readonly result: Promise<RunResult>;
  /** Destroy the isolate immediately. Safe to call more than once. */
  cancel(): void;
}

export interface RunCallbacks {
  onStatus?(phase: string, detail?: string): void;
  onProgress?(loaded: number, total: number): void;
  onOutput?(stream: 'stdout' | 'stderr', chunk: string): void;
}

export interface RunOptions extends RunCallbacks {
  readonly source: string;
  readonly args?: readonly string[];
  readonly stdin?: string;
  /** Base URL for a lazily loaded runtime (Pyodide). */
  readonly runtimeBaseUrl?: string;
  /** Path of the sandbox document. Override to move it to another origin. */
  readonly sandboxPath?: string;
}

let runCounter = 0;

export function runDemo(demo: RunnableDemo, options: RunOptions): RunHandle {
  const runId = `r${++runCounter}`;
  const request: RunRequest = {
    type: 'run',
    runId,
    runtime: demo.runtime,
    ...(demo.artifact ? { artifact: demo.artifact } : {}),
    input: {
      source: options.source,
      args: options.args ?? demo.args ?? [],
      stdin: options.stdin ?? demo.stdin ?? '',
    },
    maxOutputBytes: demo.maxOutputBytes,
    ...(options.runtimeBaseUrl ? { runtimeBaseUrl: options.runtimeBaseUrl } : {}),
  };

  // Never throws. Creating an isolate can fail synchronously — `new Worker`
  // under a restrictive policy, `crypto.randomUUID` outside a secure context —
  // and the caller has already switched its UI to "running" by then. A failed
  // result keeps every outcome on the one path the caller already handles.
  try {
    return ISOLATE_FOR_RUNTIME[demo.runtime] === 'worker'
      ? runInWorker(demo, request, options)
      : runInSandbox(demo, request, options);
  } catch (error) {
    const message = `could not start the ${demo.runtime} runtime: ${error instanceof Error ? error.message : String(error)}`;
    options.onOutput?.('stderr', `${message}\n`);
    return {
      result: Promise.resolve({ stdout: '', stderr: `${message}\n`, truncated: false, durationMs: 0, exitCode: 1, timedOut: false }),
      cancel: () => undefined,
    };
  }
}

/**
 * Collects events into a result and enforces the timeout.
 *
 * Shared by both isolates so the two cannot drift in how they report a run —
 * an important property when the only difference that should matter is *where*
 * the code ran.
 */
function createCollector(
  demo: RunnableDemo,
  runId: string,
  callbacks: RunCallbacks,
  destroy: () => void
): {
  handle(event: RunEvent): void;
  fail(message: string): void;
  result: Promise<RunResult>;
  dispose(): void;
} {
  let stdout = '';
  let stderr = '';
  let truncated = false;
  let settled = false;
  const started = performance.now();

  let resolve!: (value: RunResult) => void;
  const result = new Promise<RunResult>((r) => {
    resolve = r;
  });

  const finish = (partial: Partial<RunResult> & { exitCode: number; timedOut: boolean }): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    destroy();
    resolve({
      stdout,
      stderr,
      truncated,
      durationMs: Math.round(performance.now() - started),
      ...partial,
    });
  };

  const timer = setTimeout(() => {
    callbacks.onOutput?.(
      'stderr',
      `\n[timed out after ${demo.timeoutMs} ms — the isolate was destroyed]\n`
    );
    stderr += `\n[timed out after ${demo.timeoutMs} ms]\n`;
    finish({ exitCode: 124, timedOut: true });
  }, demo.timeoutMs);

  const append = (stream: 'stdout' | 'stderr', chunk: string): void => {
    // The isolates cap their own output, but a compromised or buggy one must
    // not be able to grow the parent's heap without bound either.
    if (stdout.length + stderr.length > demo.maxOutputBytes * 2) {
      truncated = true;
      return;
    }
    if (stream === 'stdout') stdout += chunk;
    else stderr += chunk;
    callbacks.onOutput?.(stream, chunk);
  };

  return {
    handle(event: RunEvent): void {
      if (event.runId !== runId && event.type !== 'ready') return;
      switch (event.type) {
        case 'status':
          callbacks.onStatus?.(event.phase, event.detail);
          break;
        case 'progress':
          callbacks.onProgress?.(event.loaded, event.total);
          break;
        case 'stdout':
        case 'stderr':
          append(event.type, event.chunk);
          break;
        case 'done':
          finish({ exitCode: event.exitCode, timedOut: false });
          break;
        case 'failed':
          append('stderr', `${event.message}\n`);
          finish({ exitCode: 1, timedOut: false });
          break;
        default:
          break;
      }
    },
    fail(message: string): void {
      append('stderr', `${message}\n`);
      finish({ exitCode: 1, timedOut: false });
    },
    result,
    dispose(): void {
      finish({ exitCode: 130, timedOut: false });
    },
  };
}

// ------------------------------------------------------------------ worker

function runInWorker(demo: RunnableDemo, request: RunRequest, options: RunOptions): RunHandle {
  // `new URL(..., import.meta.url)` is the form Vite recognises: the worker is
  // emitted as its own chunk and hashed, rather than being inlined into the
  // page bundle. It is downloaded when a demo runs, not when a page loads.
  const worker = new Worker(new URL('./wasi-worker.ts', import.meta.url), {
    type: 'module',
    name: `demo-${demo.id}`,
  });

  const collector = createCollector(demo, request.runId, options, () => worker.terminate());

  worker.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (isRunEvent(event.data)) collector.handle(event.data);
  });
  worker.addEventListener('error', (event) => {
    // `message` is empty when the script itself failed to load (a 404, a CSP
    // block), which is the case most worth explaining.
    event.preventDefault();
    collector.fail(event.message ? `worker error: ${event.message}` : 'the worker script failed to load');
  });
  worker.addEventListener('messageerror', () => collector.fail('the worker sent a message that could not be read'));

  worker.postMessage(request);

  return { result: collector.result, cancel: () => collector.dispose() };
}

// ----------------------------------------------------------------- sandbox

function runInSandbox(demo: RunnableDemo, request: RunRequest, options: RunOptions): RunHandle {
  const token = crypto.randomUUID();
  const base = options.sandboxPath ?? '/sandbox/';

  const iframe = document.createElement('iframe');

  /*
   * `allow-scripts` and nothing else.
   *
   * Omitting `allow-same-origin` is what gives this frame an opaque origin:
   * no access to our cookies, storage or DOM, and no credentialed requests to
   * our own API. Adding `allow-same-origin` alongside `allow-scripts` would
   * let the frame remove its own sandbox attribute and reload — the two
   * together are equivalent to no sandbox at all.
   */
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('tabindex', '-1');
  iframe.setAttribute('title', 'Demo sandbox');
  iframe.src = `${base}#t=${encodeURIComponent(token)}`;
  iframe.style.cssText = 'position:absolute;width:1px;height:1px;border:0;opacity:0;pointer-events:none';

  const channel = new MessageChannel();
  let destroyed = false;

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    // Removing the element tears down the frame's event loop, which is the
    // only way to stop a synchronous infinite loop inside it.
    channel.port1.close();
    iframe.remove();
  };

  const collector = createCollector(demo, request.runId, options, destroy);

  channel.port1.onmessage = (event: MessageEvent<unknown>) => {
    if (!isRunEvent(event.data)) return;
    if (event.data.type === 'ready') {
      channel.port1.postMessage(request);
      return;
    }
    collector.handle(event.data);
  };

  iframe.addEventListener('load', () => {
    // The frame has an opaque origin, so the target origin must be '*'. The
    // token in the fragment is what the frame checks instead — it was never
    // transmitted, so only this page knows it.
    iframe.contentWindow?.postMessage({ kind: 'connect', token }, '*', [channel.port2]);
  });

  iframe.addEventListener('error', () => collector.fail('sandbox failed to load'));

  document.body.append(iframe);

  return { result: collector.result, cancel: () => collector.dispose() };
}

// ----------------------------------------------------------------- support

export interface RuntimeSupport {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Check a runtime can work here before offering a Run button that will fail.
 *
 * WebAssembly is absent in a few locked-down enterprise browsers and in some
 * privacy modes. Saying so up front is better than a stack trace.
 */
export function checkSupport(demo: RunnableDemo): RuntimeSupport {
  if (demo.runtime === 'wasi') {
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function') {
      return { ok: false, reason: 'This browser has WebAssembly disabled, so the C demo cannot run.' };
    }
    if (typeof Worker !== 'function') {
      return { ok: false, reason: 'This browser does not support Web Workers.' };
    }
  }
  if (ISOLATE_FOR_RUNTIME[demo.runtime] === 'sandbox' && typeof MessageChannel !== 'function') {
    return { ok: false, reason: 'This browser cannot create the sandboxed frame this demo needs.' };
  }
  return { ok: true };
}
