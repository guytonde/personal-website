/**
 * Demo panel island.
 *
 * Progressive enhancement, properly: the server renders the source, the
 * output pane and a disabled Run button. This script enables the button and
 * wires it up. With JavaScript off you still get a readable listing and an
 * honest note that it cannot run — not a blank rectangle.
 *
 * Everything this module needs about a demo arrives as `data-` attributes on
 * the rendered element. It deliberately does *not* import src/config/demos.ts:
 * that module holds every demo's source, and importing it would bundle all of
 * it into the page a second time, on top of the copy already in the HTML.
 * Adding a demo therefore costs zero bytes of JavaScript.
 */

import type { DemoArtifact, RunnableDemo, RuntimeKind } from '../../shared/demos';
import { checkSupport, runDemo, type RunHandle } from './runner';

interface Panel {
  readonly demo: RunnableDemo;
  readonly root: HTMLElement;
  readonly editor: HTMLTextAreaElement;
  readonly output: HTMLElement;
  readonly runButton: HTMLButtonElement;
  readonly resetButton: HTMLButtonElement | null;
  readonly status: HTMLElement;
  readonly progress: HTMLElement | null;
  readonly argsInput: HTMLInputElement | null;
  readonly runtimeBaseUrl: string | undefined;
}

const RUNTIMES: readonly RuntimeKind[] = ['wasi', 'python', 'javascript', 'typescript'];

export function mountDemoPanels(scope: ParentNode = document): void {
  for (const root of scope.querySelectorAll<HTMLElement>('[data-demo]')) {
    if (root.dataset.mounted === '1') continue;
    root.dataset.mounted = '1';
    mount(root);
  }
}

function readDemo(root: HTMLElement): RunnableDemo | null {
  const id = root.dataset.demo;
  const runtime = root.dataset.runtime as RuntimeKind | undefined;
  if (!id || !runtime || !RUNTIMES.includes(runtime)) return null;

  const artifactUrl = root.dataset.artifact;
  const artifact: DemoArtifact | undefined = artifactUrl
    ? {
        url: artifactUrl,
        bytes: Number(root.dataset.artifactBytes ?? 0),
        ...(root.dataset.artifactSha ? { sha256: root.dataset.artifactSha } : {}),
      }
    : undefined;

  return {
    id,
    runtime,
    ...(artifact ? { artifact } : {}),
    args: (root.dataset.args ?? '').length > 0 ? root.dataset.args!.split(' ') : [],
    stdin: root.dataset.stdin ?? '',
    // Clamped, so a hand-edited attribute cannot disable the timeout.
    timeoutMs: clamp(Number(root.dataset.timeout ?? 5000), 1000, 60_000),
    maxOutputBytes: clamp(Number(root.dataset.maxOutput ?? 32768), 1024, 1024 * 1024),
  };
}

function mount(root: HTMLElement): void {
  const parsed = readDemo(root);
  if (!parsed) return;

  const editorEl = root.querySelector<HTMLTextAreaElement>('[data-role=editor]');
  const outputEl = root.querySelector<HTMLElement>('[data-role=output]');
  const runEl = root.querySelector<HTMLButtonElement>('[data-role=run]');
  const statusEl = root.querySelector<HTMLElement>('[data-role=status]');
  if (!editorEl || !outputEl || !runEl || !statusEl) return;

  // Re-bound as consts so the nested `start()` keeps the non-null narrowing;
  // TypeScript discards it across a function boundary for `let`-like bindings.
  const demo = parsed;
  const editor = editorEl;
  const output = outputEl;
  const runButton = runEl;
  const status = statusEl;

  const panel: Panel = {
    demo,
    root,
    editor,
    output,
    runButton,
    status,
    resetButton: root.querySelector<HTMLButtonElement>('[data-role=reset]'),
    progress: root.querySelector<HTMLElement>('[data-role=progress]'),
    argsInput: root.querySelector<HTMLInputElement>('[data-role=args]'),
    runtimeBaseUrl: root.dataset.runtimeBase,
  };

  const support = checkSupport(demo);
  if (!support.ok) {
    status.textContent = support.reason ?? 'unsupported in this browser';
    runButton.textContent = 'Unavailable';
    return;
  }

  const original = editor.value;
  let active: RunHandle | null = null;

  runButton.disabled = false;
  runButton.textContent = 'Run';

  panel.resetButton?.addEventListener('click', () => {
    editor.value = original;
    status.textContent = 'reset';
  });

  runButton.addEventListener('click', () => {
    if (active) {
      active.cancel();
      active = null;
      return;
    }
    active = start();
  });

  // Ctrl/Cmd+Enter runs, which is what anyone who has used a REPL will try.
  editor.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!active) active = start();
    }
  });

  function start(): RunHandle {
    output.textContent = '';
    runButton.textContent = 'Stop';
    root.dataset.state = 'running';
    status.textContent = 'starting';
    if (panel.progress) panel.progress.hidden = false;

    const handle = runDemo(demo, {
      source: editor.value,
      args: parseArgs(panel.argsInput?.value ?? '', demo.args ?? []),
      ...(panel.runtimeBaseUrl ? { runtimeBaseUrl: panel.runtimeBaseUrl } : {}),
      onStatus: (phase, detail) => {
        status.textContent = detail ? `${phase}: ${detail}` : phase;
      },
      onProgress: (loaded, total) => {
        if (total > 0) status.textContent = `downloading ${Math.round((loaded / total) * 100)}%`;
      },
      onOutput: (stream, chunk) => appendOutput(panel, stream, chunk),
    });

    void handle.result.then((result) => {
      active = null;
      runButton.textContent = 'Run';
      root.dataset.state = result.exitCode === 0 ? 'ok' : 'error';
      if (panel.progress) panel.progress.hidden = true;

      const verdict = result.timedOut
        ? 'timed out'
        : result.exitCode === 0
          ? 'finished'
          : `exit ${result.exitCode}`;
      status.textContent = `${verdict} in ${result.durationMs} ms`;

      if (result.truncated) appendOutput(panel, 'stderr', '\n[output truncated]\n');
    });

    return handle;
  }
}

/**
 * Append output without re-rendering the pane.
 *
 * Text nodes, never innerHTML. Program output is untrusted input to this page,
 * and the entire point of the sandbox is undone if its stdout can inject
 * markup into the parent document.
 */
function appendOutput(panel: Panel, stream: 'stdout' | 'stderr', chunk: string): void {
  const nearBottom =
    panel.output.scrollTop + panel.output.clientHeight >= panel.output.scrollHeight - 24;

  if (stream === 'stderr') {
    const span = document.createElement('span');
    span.className = 'err';
    span.append(document.createTextNode(chunk));
    panel.output.append(span);
  } else {
    panel.output.append(document.createTextNode(chunk));
  }

  // Follow the tail only if the reader was already at the bottom; yanking the
  // scroll position while somebody is reading earlier output is infuriating.
  if (nearBottom) panel.output.scrollTop = panel.output.scrollHeight;
}

/** Split an argument string on whitespace, honouring simple quoting. */
function parseArgs(raw: string, fallback: readonly string[]): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [...fallback];
  return (trimmed.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((part) =>
    /^["']/.test(part) ? part.slice(1, -1) : part
  );
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
