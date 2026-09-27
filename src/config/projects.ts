/**
 * Project catalogue.
 *
 * `demo` names an entry in src/config/demos.ts. When present, the project page
 * renders a live runner below the write-up; the demo itself is defined once
 * and can appear on several pages.
 */

export type ProjectStatus = 'active' | 'maintained' | 'archived' | 'prototype';

export interface ProjectImage {
  /** Root-relative path under /public. Prefer AVIF or WebP. */
  readonly src: string;
  readonly alt: string;
  readonly width: number;
  readonly height: number;
  readonly caption?: string;
}

export interface Project {
  readonly slug: string;
  readonly name: string;
  /** One line for list views. */
  readonly summary: string;
  readonly status: ProjectStatus;
  readonly year: string;
  readonly tech: readonly string[];
  readonly source?: string;
  readonly live?: string;
  /** Id from src/config/demos.ts. */
  readonly demo?: string;
  readonly featured?: boolean;
  /** Paragraphs for the project page. */
  readonly details: readonly string[];
  /** Rendered as a definition list of engineering facts. */
  readonly facts?: Readonly<Record<string, string>>;
  readonly images?: readonly ProjectImage[];
}

export const projects: readonly Project[] = [
  {
    slug: 'vault',
    name: 'Vault',
    summary: 'End-to-end encrypted family location sharing where the server holds no keys.',
    status: 'active',
    year: '2026',
    tech: ['TypeScript', 'Web Crypto', 'X25519', 'AES-GCM', 'Cloudflare R2', 'Durable Objects'],
    featured: true,
    demo: 'vault-envelope',
    details: [
      'Life360 is genuinely useful and genuinely alarming: a continuously updated map of where ' +
        'your family is, held in plaintext by a company you have no relationship with. Vault is ' +
        'the same product with the trust removed.',
      'Location fixes are encrypted in the browser under a per-family epoch key before upload. ' +
        'R2 receives ciphertext and an opaque object key; the Worker can move blobs, enforce ' +
        'membership and verify signatures, but has no path to a coordinate. Removing a member ' +
        'mints a new epoch, so they lose access to everything uploaded afterwards.',
      'What it does not do is equally important, and is written down rather than glossed over: ' +
        'a removed member keeps whatever they already decrypted, and a compromised device is a ' +
        'compromised device. The threat model is published alongside the code.',
    ],
    facts: {
      'Key agreement': 'X25519, ephemeral-static, per envelope',
      'Content encryption': 'AES-256-GCM with header as AAD',
      'Signatures': 'Ed25519, per device, verified at the edge',
      'Server knowledge': 'opaque ids, object sizes, timestamps',
      'Rekey trigger': 'membership change, or scheduled',
    },
  },
  {
    slug: 'homelab-hub',
    name: 'Homelab Hub',
    summary: 'A private dashboard fed by an agent that never accepts an inbound connection.',
    status: 'active',
    year: '2026',
    tech: ['TypeScript', 'Durable Objects', 'WebSocket', 'Node', 'Ed25519'],
    featured: true,
    details: [
      'Every homelab dashboard tutorial ends with "now forward port 3000". This one does not ' +
        'open a port at all. An agent inside the LAN holds an outbound WebSocket to a Durable ' +
        'Object and pushes signed snapshots; the dashboard reads from the Durable Object.',
      'The consequence is that Cloudflare has no route into the network — there is nothing to ' +
        'scan and nothing to brute force. If the agent stops, the dashboard goes stale and says ' +
        'so, which is a much better failure mode than an exposed service.',
      'For the cases that genuinely need request/response — pulling a log tail, hitting an ' +
        'internal UI — the same agent can proxy over the existing socket, or you put Cloudflare ' +
        'Tunnel in front with Access policies.',
    ],
    facts: {
      Transport: 'outbound WebSocket, hibernatable',
      'Inbound ports': 'none',
      'Snapshot auth': 'Ed25519 over a canonical body',
      Staleness: 'surfaced in the UI after 90s',
    },
  },
  {
    slug: 'wasm-playground',
    name: 'Browser Execution Sandbox',
    summary: 'One runner for C, Python, JavaScript and TypeScript — all client-side.',
    status: 'active',
    year: '2026',
    tech: ['WebAssembly', 'WASI', 'Pyodide', 'Web Workers', 'TypeScript'],
    featured: true,
    demo: 'sieve-c',
    details: [
      'The demos on this site run entirely in your browser. No source code is transmitted, and ' +
        'nothing executes on a server — which is the only design where "run arbitrary code" is ' +
        'not an invitation to be owned.',
      'C and C++ are compiled ahead of time to WASI-targeted WebAssembly and executed against a ' +
        'hand-written syscall shim — about 200 lines covering the handful of calls a console ' +
        'program actually makes. Python lazily loads Pyodide, never on the critical path of any ' +
        'other page. JavaScript and TypeScript execute in a sandboxed iframe with an opaque ' +
        'origin so they cannot reach this site’s cookies or storage.',
      'Every runtime is behind the same adapter interface, so adding a language is one file.',
    ],
    facts: {
      'C/C++': 'wasi-sdk clang, precompiled .wasm',
      Python: 'Pyodide, lazily loaded on demand',
      'JS/TS': 'opaque-origin iframe',
      Timeouts: 'enforced by destroying the isolate',
      'Main-thread cost': 'zero — nothing runs on it',
    },
  },
  {
    slug: 'this-site',
    name: 'This Website',
    summary: 'Static HTML, one stylesheet, a build that fails if it gets fat.',
    status: 'maintained',
    year: '2026',
    tech: ['Astro', 'Cloudflare Workers', 'TypeScript', 'CSS'],
    details: [
      'Four npm dependencies, no UI framework shipped to the browser, no web fonts, no ' +
        'analytics, no third-party requests. Every public page is HTML generated at build time ' +
        'and served from the edge without waking a Worker.',
      'The part I actually care about is the budget check: the build measures Brotli-compressed ' +
        'HTML, CSS and JS per route and exits non-zero when a limit is crossed. Performance ' +
        'regressions become merge blockers instead of things you notice six months later.',
    ],
    facts: {
      'npm dependencies': '4 top-level, 0 runtime',
      'JS on the home page': '0 bytes external',
      'Budget enforcement': 'build fails over budget',
    },
  },
];

export const featuredProjects = projects.filter((p) => p.featured);

export const projectBySlug = (slug: string): Project | undefined =>
  projects.find((p) => p.slug === slug);
