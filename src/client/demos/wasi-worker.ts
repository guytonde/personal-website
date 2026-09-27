/**
 * Web Worker that runs precompiled WebAssembly.
 *
 * This isolate is for artifacts *we* compiled. It runs on the site's origin,
 * which is acceptable precisely because no user-supplied code executes here —
 * the user picks the arguments, not the program. User code goes to the
 * sandboxed iframe instead; see src/shared/demos.ts for why the two differ.
 *
 * Runaway loops are handled by the parent calling `worker.terminate()`. That
 * is the only reliable way: WebAssembly has no preemption in the browser, no
 * fuel metering, and no way to interrupt a tight loop from outside. Killing
 * the thread is not a fallback, it is the mechanism.
 */

import type { RunEvent, RunRequest } from '../../shared/demos';
import { OutputLimitExceeded, Wasi, instantiateWasi } from './wasi';

const post = (event: RunEvent): void => {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(event);
};

self.addEventListener('message', (event: MessageEvent<RunRequest>) => {
  const request = event.data;
  if (request?.type !== 'run') return;
  void run(request);
});

async function run(request: RunRequest): Promise<void> {
  const { runId } = request;
  const started = performance.now();

  if (!request.artifact) {
    post({ type: 'failed', runId, message: 'No WebAssembly artifact configured for this demo.' });
    return;
  }

  // Output is batched rather than posted per write. A program printing a line
  // at a time would otherwise generate thousands of structured-clone messages
  // and the main thread would spend longer rendering than the program spent
  // running.
  let buffered = '';
  let bufferedStream: 'stdout' | 'stderr' = 'stdout';
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    if (buffered.length === 0) return;
    post({ type: bufferedStream, runId, chunk: buffered });
    buffered = '';
    flushTimer = null;
  };

  const emit = (stream: 'stdout' | 'stderr', text: string): void => {
    if (stream !== bufferedStream) {
      flush();
      bufferedStream = stream;
    }
    buffered += text;
    if (buffered.length > 8192) {
      flush();
      return;
    }
    flushTimer ??= setTimeout(flush, 16);
  };

  try {
    post({ type: 'status', runId, phase: 'fetching', detail: request.artifact.url });

    const wasi = new Wasi({
      // argv[0] is the program name by convention; C code reads arguments
      // from index 1 onward.
      args: ['demo', ...request.input.args],
      stdin: request.input.stdin,
      maxOutputBytes: request.maxOutputBytes,
      onOutput: emit,
    });

    const instance = await instantiateWasi(request.artifact.url, wasi, {
      ...(request.artifact.sha256 ? { sha256: request.artifact.sha256 } : {}),
      onProgress: (loaded, total) => post({ type: 'progress', runId, loaded, total }),
    });

    post({ type: 'status', runId, phase: 'running' });

    const exitCode = await wasi.start(instance);
    flush();

    post({ type: 'done', runId, exitCode, durationMs: Math.round(performance.now() - started) });
  } catch (error) {
    flush();

    if (error instanceof OutputLimitExceeded) {
      post({
        type: 'failed',
        runId,
        message: `Output exceeded ${request.maxOutputBytes} bytes and was stopped.`,
      });
      return;
    }

    if (error instanceof WebAssembly.RuntimeError) {
      // An out-of-bounds access or a failed assertion in the C code. Report it
      // as the program's fault, because it is.
      post({ type: 'failed', runId, message: `WebAssembly trap: ${error.message}` });
      return;
    }

    post({ type: 'failed', runId, message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (flushTimer !== null) clearTimeout(flushTimer);
  }
}
