/**
 * Proof-of-work solver.
 *
 * Runs in a Web Worker for one reason: at 17 bits the median solve is a
 * hundred milliseconds or so, and at 20 bits it is closer to a second. On the
 * main thread that is a frozen page — no scrolling, no theme toggle, no
 * cursor. Here it is a background thread and the page stays usable while the
 * resume assembles itself.
 *
 * `crypto.subtle.digest` is available in workers, so this needs nothing the
 * page does not already have.
 */

import { fromBase64Url } from '../../shared/encoding';
import { solvePow } from '../../shared/pow';

interface SolveRequest {
  readonly type: 'solve';
  readonly jobId: number;
  readonly seed: string;
  readonly index: number;
  readonly difficulty: number;
}

type SolveResponse =
  | { readonly type: 'solved'; readonly jobId: number; readonly nonce: string; readonly attempts: number }
  | { readonly type: 'progress'; readonly jobId: number; readonly attempts: number }
  | { readonly type: 'error'; readonly jobId: number; readonly message: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;

const post = (message: SolveResponse): void => scope.postMessage(message);

/** Set when the page navigates away mid-solve; checked every 4096 attempts. */
const cancelled = { aborted: false };

scope.addEventListener('message', (event: MessageEvent<SolveRequest | { type: 'cancel' }>) => {
  const message = event.data;

  if (message?.type === 'cancel') {
    cancelled.aborted = true;
    return;
  }
  if (message?.type !== 'solve') return;

  cancelled.aborted = false;
  void solve(message);
});

async function solve(request: SolveRequest): Promise<void> {
  let attempts = 0;
  try {
    const nonce = await solvePow(fromBase64Url(request.seed), request.index, request.difficulty, {
      signal: cancelled,
      onProgress: (n) => {
        attempts = n;
        // Throttled to roughly ten updates a second; the UI only needs to look
        // alive, and postMessage is not free.
        if (n % 32768 === 0) post({ type: 'progress', jobId: request.jobId, attempts: n });
      },
    });
    post({ type: 'solved', jobId: request.jobId, nonce, attempts });
  } catch (error) {
    post({
      type: 'error',
      jobId: request.jobId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
