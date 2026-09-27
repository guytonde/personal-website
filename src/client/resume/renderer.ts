/**
 * Resume renderer.
 *
 * Fetches a challenge, solves one proof of work per section in a Web Worker,
 * exchanges each solution for an encrypted section, decrypts it, and builds
 * the DOM.
 *
 * What this achieves, stated honestly
 * -----------------------------------
 * Bulk and casual extraction get expensive: the content is absent from the
 * HTML source, each section costs real CPU, solutions are single-use, and the
 * whole thing is rate limited per client. `curl` gets a challenge and nothing
 * else. A naive crawler gets nothing.
 *
 * What it does not achieve: secrecy. A headless browser executes this file
 * exactly as your browser does, and then it has the text. That is not a flaw
 * in the implementation — it follows from the resume being readable at all.
 * See docs/RESUME-PRIVACY.md.
 *
 * Accessibility is not traded away for any of this. The rendered DOM uses
 * ordinary headings, lists and `<time>`, so screen readers get a normal
 * document. Only the *class names* are meaningless, and class names are not
 * something assistive technology reads.
 */

import { fromBase64Url } from '../../shared/encoding';
import { deriveSectionKey } from '../../shared/pow';
import { aesGcmDecrypt } from '../../shared/webcrypto';
import type { ApiResponse, ResumeChallenge, ResumeSectionResponse } from '../../shared/types';

interface Elements {
  readonly host: HTMLElement;
  readonly status: HTMLElement;
  readonly progress: HTMLElement | null;
  readonly trigger: HTMLButtonElement | null;
}

export class ResumeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ResumeError';
    this.code = code;
  }
}

export function mountResume(): void {
  const host = document.querySelector<HTMLElement>('[data-rs]');
  if (!host) return;

  const elements: Elements = {
    host,
    status: host.querySelector<HTMLElement>('[data-rs-status]') ?? host,
    progress: host.querySelector<HTMLElement>('[data-rs-progress]'),
    trigger: host.querySelector<HTMLButtonElement>('[data-rs-go]'),
  };

  // Auto-start unless the page asked for an explicit gesture. The gesture
  // variant exists for `high-friction`, where the work is long enough that
  // spending it on a visitor who is only passing through is rude.
  if (elements.trigger) {
    elements.trigger.disabled = false;
    elements.trigger.addEventListener('click', () => {
      elements.trigger!.disabled = true;
      elements.trigger!.hidden = true;
      void load(elements);
    });
    return;
  }

  void load(elements);
}

async function load(elements: Elements): Promise<void> {
  const { host, status } = elements;
  host.setAttribute('aria-busy', 'true');

  let worker: Worker | null = null;

  try {
    setStatus(status, 'Starting…');

    const challenge = await getJson<ResumeChallenge>('/api/r/c');

    if (challenge.difficulty > 0) {
      worker = new Worker(new URL('./pow-worker.ts', import.meta.url), {
        type: 'module',
        name: 'resume-pow',
      });
    }

    const target = document.createElement('div');
    target.className = 'rs-doc';

    for (let index = 0; index < challenge.sections; index++) {
      // Once per section, never per hash: this is an aria-live region, and a
      // counter ticking every few hundred milliseconds would be read aloud
      // continuously. The progress bar carries the finer-grained motion.
      setStatus(status, `Loading part ${index + 1} of ${challenge.sections}…`);
      setProgress(elements, index / challenge.sections);

      const nonce = worker
        ? await solveWith(worker, challenge.seed, index, challenge.difficulty, () => {})
        : '0';

      const section = await postJson<ResumeSectionResponse>('/api/r/s', {
        ticket: challenge.ticket,
        nonce,
        index,
      });

      const key = await deriveSectionKey(fromBase64Url(challenge.seed), index, nonce);
      const padded = await aesGcmDecrypt(key, fromBase64Url(section.iv), fromBase64Url(section.body));

      renderSection(target, JSON.parse(unpad(padded)) as unknown[]);

      // Painted as each section arrives rather than at the end: the reader
      // starts reading the header while the experience section is still being
      // worked out.
      host.querySelector('.rs-doc')?.remove();
      host.append(target);
    }

    setProgress(elements, 1);
    setStatus(status, '');
    host.dataset.rsState = 'ready';
  } catch (error) {
    host.dataset.rsState = 'error';
    renderError(elements, error);
  } finally {
    host.removeAttribute('aria-busy');
    worker?.terminate();
  }
}

// ------------------------------------------------------------------ transport

/** Long enough for a slow mobile connection; short enough that a dead one says so. */
const REQUEST_TIMEOUT_MS = 20_000;
/**
 * Upper bound for one proof of work. The expected time is well under a
 * second; this only exists so a stalled worker ends in an error with a retry
 * button rather than "Loading part 1 of 5…" forever.
 */
const SOLVE_TIMEOUT_MS = 90_000;

async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      credentials: 'omit',
      cache: 'no-store',
      ...(typeof AbortSignal.timeout === 'function' && { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
    });
  } catch (error) {
    // A TypeError here is the browser's "Failed to fetch": offline, DNS, a
    // blocked request. Reported in words rather than as the raw exception.
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
    throw new ResumeError(
      'transport',
      timedOut ? 'The server took too long to answer.' : 'Could not reach the server. Check your connection.'
    );
  }
}

async function getJson<T>(url: string): Promise<T> {
  return unwrap<T>(await request(url, { headers: { accept: 'application/json' } }));
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  return unwrap<T>(
    await request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

async function unwrap<T>(response: Response): Promise<T> {
  let payload: ApiResponse<T>;
  try {
    payload = (await response.json()) as ApiResponse<T>;
  } catch {
    throw new ResumeError('transport', `Unexpected response (HTTP ${response.status}).`);
  }
  if (!payload || typeof payload !== 'object') {
    throw new ResumeError('transport', `Unexpected response (HTTP ${response.status}).`);
  }
  if (!payload.ok) {
    throw new ResumeError(payload.error, payload.message);
  }
  return payload.data;
}

function solveWith(
  worker: Worker,
  seed: string,
  index: number,
  difficulty: number,
  onProgress: (attempts: number) => void
): Promise<string> {
  const jobId = index;
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      worker.removeEventListener('message', handler);
      worker.removeEventListener('error', onError);
    };

    const handler = (event: MessageEvent<{ type: string; jobId: number; nonce?: string; attempts?: number; message?: string }>) => {
      const message = event.data;
      if (!message || message.jobId !== jobId) return;

      if (message.type === 'progress') {
        onProgress(message.attempts ?? 0);
        return;
      }
      cleanup();
      if (message.type === 'solved' && message.nonce) resolve(message.nonce);
      else reject(new ResumeError('proof_failed', message.message ?? 'proof of work failed'));
    };

    // A worker that fails to load (blocked, 404) posts nothing; it only fires
    // `error`. Without this listener the promise would never settle.
    const onError = (event: ErrorEvent): void => {
      event.preventDefault();
      cleanup();
      reject(new ResumeError('proof_failed', 'The background worker for this page failed to start.'));
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new ResumeError('proof_failed', 'This is taking far longer than it should.'));
    }, SOLVE_TIMEOUT_MS);

    worker.addEventListener('message', handler);
    worker.addEventListener('error', onError);
    worker.postMessage({ type: 'solve', jobId, seed, index, difficulty });
  });
}

function unpad(padded: Uint8Array): string {
  const length = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0, false);
  return new TextDecoder().decode(padded.subarray(4, 4 + length));
}

// -------------------------------------------------------------------- render

/**
 * Build the DOM from positional tuples.
 *
 * The payload is `["x", [[title, org, start, ...], ...]]` rather than keyed
 * objects, so a scraper that reaches the plaintext still has to reverse the
 * layout instead of reading field names. Minor friction, listed as such in the
 * documentation — it is not load bearing.
 *
 * Class names are short and meaningless (`rs-a`, `rs-b`) so there is no
 * `.resume-content` or `.job-title` to select on. Element semantics are
 * completely ordinary, because those are what accessibility depends on.
 */
function renderSection(target: HTMLElement, payload: unknown[]): void {
  const kind = payload[0];

  if (kind === 'h') {
    const [, name, headline, location, email, website, summary, updated] = payload as string[];
    const header = el('header', 'rs-a');
    header.append(el('h1', 'rs-n', name));
    header.append(el('p', 'rs-h', headline));

    const meta = el('p', 'rs-m');
    meta.append(document.createTextNode(location ?? ''));
    if (email) {
      meta.append(document.createTextNode(' · '));
      meta.append(anchor(`mailto:${email}`, email));
    }
    if (website) {
      meta.append(document.createTextNode(' · '));
      meta.append(anchor(website, website.replace(/^https?:\/\//, '')));
    }
    header.append(meta);

    if (summary) header.append(el('p', 'rs-s', summary));
    if (updated) {
      const time = el('p', 'rs-u');
      const stamp = document.createElement('time');
      stamp.dateTime = updated;
      stamp.textContent = `updated ${updated}`;
      time.append(stamp);
      header.append(time);
    }
    target.append(header);
    return;
  }

  if (kind === 'x') {
    const roles = payload[1] as unknown[][];
    if (roles.length === 0) return;

    // One "Experience" heading even though the roles arrive in two sections.
    if (!target.querySelector('[data-x]')) {
      const heading = el('h2', 'rs-t', 'Experience');
      heading.setAttribute('data-x', '');
      target.append(heading);
    }

    for (const role of roles) {
      const [title, org, start, end, location, bullets, tech] = role as [
        string, string, string, string, string, string[], string[],
      ];

      const article = el('section', 'rs-b');
      article.append(el('h3', 'rs-r', `${title} · ${org}`));

      const period = el('p', 'rs-p');
      const from = document.createElement('time');
      from.dateTime = start;
      from.textContent = start;
      period.append(from, document.createTextNode(' – '));
      if (end) {
        const to = document.createElement('time');
        to.dateTime = end;
        to.textContent = end;
        period.append(to);
      } else {
        period.append(document.createTextNode('present'));
      }
      if (location) period.append(document.createTextNode(` · ${location}`));
      article.append(period);

      if (bullets?.length) {
        const list = el('ul', 'rs-l');
        for (const bullet of bullets) list.append(el('li', '', bullet));
        article.append(list);
      }
      if (tech?.length) {
        article.append(el('p', 'rs-k', tech.join(' · ')));
      }
      target.append(article);
    }
    return;
  }

  if (kind === 's') {
    const [, skills, education] = payload as [string, [string, string[]][], [string, string, string, string][]];

    if (skills?.length) {
      target.append(el('h2', 'rs-t', 'Skills'));
      const list = el('dl', 'rs-d');
      for (const [label, items] of skills) {
        list.append(el('dt', '', label));
        list.append(el('dd', '', items.join(', ')));
      }
      target.append(list);
    }

    if (education?.length) {
      target.append(el('h2', 'rs-t', 'Education'));
      for (const [credential, institution, year, detail] of education) {
        const article = el('section', 'rs-b');
        article.append(el('h3', 'rs-r', `${credential} · ${institution}`));
        const period = el('p', 'rs-p');
        const time = document.createElement('time');
        time.dateTime = year;
        time.textContent = year;
        period.append(time);
        article.append(period);
        if (detail) article.append(el('p', 'rs-c', detail));
        target.append(article);
      }
    }
    return;
  }

  if (kind === 'p') {
    const items = payload[1] as [string, string, string][];
    if (!items?.length) return;
    target.append(el('h2', 'rs-t', 'Projects'));
    const list = el('ul', 'rs-g');
    for (const [name, blurb, link] of items) {
      const item = el('li', '');
      item.append(link ? anchor(link, name) : el('strong', '', name));
      item.append(document.createTextNode(` — ${blurb}`));
      list.append(item);
    }
    target.append(list);
  }
}

function renderError(elements: Elements, error: unknown): void {
  const message =
    error instanceof ResumeError
      ? error.code === 'rate_limited'
        ? 'Too many requests from this network. Wait a minute and reload.'
        : error.message
      : 'Something went wrong loading this page.';

  setStatus(elements.status, '');
  setProgress(elements, 0);

  const box = el('p', 'note note--warn', message);
  box.setAttribute('role', 'alert');

  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn';
  retry.textContent = 'Try again';
  retry.addEventListener('click', () => {
    box.remove();
    retry.remove();
    void load(elements);
  });

  elements.host.append(box, retry);
}

// -------------------------------------------------------------------- helpers

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  // textContent, never innerHTML. The payload is decrypted bytes; treating it
  // as markup would turn the resume store into an XSS sink.
  if (text !== undefined) node.textContent = text;
  return node;
}

function anchor(href: string, text: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.href = href;
  a.textContent = text;
  a.rel = 'noopener';
  return a;
}

function setStatus(node: HTMLElement, text: string): void {
  node.textContent = text;
}

function setProgress(elements: Elements, fraction: number): void {
  if (!elements.progress) return;
  elements.progress.hidden = fraction >= 1;
  elements.progress.style.setProperty('--value', String(Math.round(fraction * 100)));
}

