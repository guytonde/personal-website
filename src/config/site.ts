/**
 * Single source of truth for everything personal about this site.
 * Editing this file should never require touching a component.
 */

export type ResumePrivacyMode = 'normal' | 'scraper-resistant' | 'high-friction';

export interface SocialLink {
  readonly label: string;
  readonly href: string;
  /** Shown next to the label in monospace, e.g. "@akshay". Optional. */
  readonly handle?: string;
  /** Exclude from the footer to keep it short. */
  readonly primary?: boolean;
}

export interface NavItem {
  readonly label: string;
  readonly href: string;
  /** Rendered only for authenticated sections. */
  readonly private?: boolean;
}

export const site = {
  /** Used for <title>, feeds, OpenGraph and structured data. */
  name: 'Akshay Gaitonde',
  shortName: 'akshay',
  /** One line. Appears in meta description and OpenGraph by default. */
  tagline: 'Systems-leaning full-stack engineer. Performance, security, and things that run at home.',
  /** Where you are. Used on the home and about pages. */
  location: 'Austin, Texas',
  /** ISO 639-1. Sets <html lang>. */
  locale: 'en',
  /** Overridden at build time by PUBLIC_SITE_URL. Keep in sync with wrangler vars. */
  url: import.meta.env.PUBLIC_SITE_URL ?? 'http://localhost:8788',

  /**
   * Contact address rendered on the About page. It is assembled client-side from
   * parts so that it is not a literal `mailto:` string in the HTML source.
   * Set to null to omit the contact block entirely.
   */
  email: { user: 'hello', domain: 'example.com' } as { user: string; domain: string } | null,

  nav: [
    { label: 'Writing', href: '/blog' },
    { label: 'Projects', href: '/projects' },
    { label: 'Resume', href: '/resume' },
    { label: 'About', href: '/about' },
  ] satisfies readonly NavItem[],

  /** Rendered in the footer and on the about page. */
  social: [
    { label: 'GitHub', href: 'https://github.com/your-handle', handle: 'your-handle', primary: true },
    { label: 'Mastodon', href: 'https://hachyderm.io/@your-handle', handle: '@your-handle' },
    { label: 'LinkedIn', href: 'https://www.linkedin.com/in/your-handle/' },
  ] satisfies readonly SocialLink[],

  feed: {
    title: 'Akshay Gaitonde — Writing',
    description: 'Notes on systems, performance, security and homelab infrastructure.',
    /** Number of entries in the Atom feed. */
    limit: 20,
  },

  /**
   * How hard the resume fights automated extraction.
   *
   *  normal            — ordinary semantic HTML, indexable, no friction.
   *  scraper-resistant — content is absent from the HTML source, delivered in
   *                      signed per-section chunks whose decryption key is
   *                      derived from a proof-of-work solution. (default)
   *  high-friction     — as above, plus higher PoW cost, shorter token lifetime,
   *                      server-enforced sequential fetch, tighter rate limits.
   *
   * See docs/RESUME-PRIVACY.md for what this does and — importantly — does not do.
   * The Worker reads the authoritative value from the RESUME_PRIVACY_MODE var;
   * this constant only controls what the static shell renders.
   */
  resumePrivacyMode: 'scraper-resistant' as ResumePrivacyMode,

  /**
   * Performance budgets, enforced by scripts/check-budget.mjs. The build FAILS
   * when a budget is exceeded. Raising a number here is a deliberate, reviewable
   * act; that is the point. Sizes are Brotli-compressed bytes.
   */
  budgets: {
    /** Any single HTML document. 14 KB ~ the initial congestion window. */
    htmlBytes: 14_336,
    /** All CSS loaded by a single page, combined. */
    cssBytes: 10_240,
    /** All JS loaded by a single page on first paint, combined. */
    jsBytes: 8_192,
    /** JS for pages under /projects/, which carry the demo runner shell. */
    jsBytesDemoPages: 14_336,
    /** Render-blocking requests for a cold first view. */
    blockingRequests: 3,
  },

  /**
   * Pages that must never load an external script. The ~500 byte inline theme
   * bootstrap is exempt: it is counted against `htmlBytes` instead, and its
   * SHA-256 is pinned in the Content-Security-Policy at build time.
   * Enforced by scripts/check-budget.mjs.
   */
  zeroJsRoutes: ['/', '/about', '/blog'] as readonly string[],
} as const;

export type Site = typeof site;
