/**
 * Personal content for the home and about pages.
 *
 * This is the file to edit when the words need changing. The components that
 * render it take no content decisions of their own, so you never have to open
 * a `.astro` file to update a job title.
 *
 * Tone: write it the way you'd say it to someone at a table. If a line would
 * work unchanged on a thousand other portfolios, it isn't saying anything.
 */

export interface NowItem {
  /** The verb, capitalised: "Building", "Reading". Set in italics. */
  readonly key: string;
  /** The rest of the sentence, no full stop. */
  readonly value: string;
  readonly href?: string;
}

export interface TimelineEntry {
  /** e.g. "2023 —" or "2021–2023". An en dash, not a hyphen. */
  readonly period: string;
  readonly what: string;
  readonly where?: string;
  readonly detail?: string;
}

export interface ToolingGroup {
  readonly label: string;
  readonly items: readonly string[];
}

export const profile = {
  /** The first thing on the home page. One or two short paragraphs. */
  intro: [
    'I’m a software engineer in Austin. Most of my work is in the unglamorous middle of systems: ' +
      'the request path, the cache, and the places where one piece of software has to decide ' +
      'whether to trust another.',
    'This is where I write things down, and where a few side projects live.',
  ],

  /** "Lately" on the home page. A handful of short, true sentences. */
  now: [
    { key: 'Building', value: 'an end-to-end encrypted location app for my family', href: '/projects/vault' },
    { key: 'Running', value: 'a three-node homelab cluster and a NAS' },
    { key: 'Rereading', value: 'Designing Data-Intensive Applications' },
    { key: 'Learning', value: 'Rust, slowly and badly' },
  ] satisfies readonly NowItem[],

  /** A paragraph of opinions, in plain sentences. Set to null to omit. */
  opinions:
    'A few things I’ve come to believe. A performance budget only counts if it can fail the ' +
    'build. If you can’t say in one sentence what a security design protects against, it ' +
    'isn’t finished. And I’d rather run four services I understand than forty I don’t — ' +
    'my homelab is mostly an excuse to test that last one.',

  /* ----------------------------------------------------------- about page */

  about: {
    /** Paragraphs. Plain strings; no markup, no components. */
    body: [
      'I work across the stack, but I’m happiest at the edges of it: the network, storage, ' +
        'and the security boundaries in between.',
      'This site is small on purpose. Every page is plain HTML built ahead of time and served ' +
        'from Cloudflare. There’s no framework running in your browser, no analytics, and ' +
        'nothing loads from anyone else’s servers. The build fails if a page gets too heavy, ' +
        'which is honestly the only reason it has stayed this way.',
      'The more interesting half is private: a dashboard for my homelab, fed by a small agent ' +
        'that only ever connects outwards, and a location-sharing app for my family that’s ' +
        'end-to-end encrypted, so the server holds data it has no way to read.',
    ],

    /** Newest first. The period hangs in the margin. */
    timeline: [
      {
        period: '2023 —',
        what: 'Senior Software Engineer',
        where: 'Company Name',
        detail: 'The request path, caching, and the parts of the platform that page you at 3am.',
      },
      {
        period: '2021–2023',
        what: 'Software Engineer',
        where: 'Another Company',
        detail: 'Internal tooling, and a slow, careful migration off a monolith.',
      },
      {
        period: '2021',
        what: 'B.S. Computer Science',
        where: 'University',
      },
    ] satisfies readonly TimelineEntry[],

    tooling: [
      { label: 'Languages', items: ['TypeScript', 'Go', 'Python', 'C', 'SQL'] },
      { label: 'Day to day', items: ['Cloudflare Workers', 'Linux', 'Docker', 'Postgres', 'SQLite'] },
      { label: 'Curious about', items: ['WebAssembly', 'applied cryptography', 'observability'] },
    ] satisfies readonly ToolingGroup[],

    /** Optional closing note. Set to null to omit. */
    colophon:
      'Set in whichever good serif your computer already has, so there’s nothing to download. ' +
      'Built with Astro and a Cloudflare Worker.',
  },
} as const;
