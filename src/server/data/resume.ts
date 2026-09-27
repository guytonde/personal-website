/**
 * Resume content.
 *
 * SERVER ONLY. This module must never reach a browser bundle.
 *
 * In `scraper-resistant` and `high-friction` modes it is imported solely by
 * the Worker, which serves it as encrypted sections. In `normal` mode the
 * Astro build imports it to render an ordinary HTML page — that is a
 * build-time import, and the module still never ships.
 *
 * `scripts/check-leaks.mjs` greps the built output for the canary below and
 * fails the build if it appears anywhere in `dist/`. If you rename this file
 * or restructure the data, keep the canary.
 */

/** Distinctive string the leak check looks for. Do not remove or reuse. */
export const RESUME_CANARY = 'rsm-canary-8f2a1c6b-do-not-remove';

export interface ResumeContact {
  readonly name: string;
  readonly headline: string;
  readonly location: string;
  /** Rendered as a link. Omit to leave it out entirely. */
  readonly email?: string;
  readonly site?: string;
}

export interface ResumeRole {
  readonly title: string;
  readonly org: string;
  readonly start: string;
  /** Empty string means "present". */
  readonly end: string;
  readonly location?: string;
  readonly bullets: readonly string[];
  readonly tech?: readonly string[];
}

export interface ResumeEducation {
  readonly credential: string;
  readonly institution: string;
  readonly year: string;
  readonly detail?: string;
}

export interface ResumeSkillGroup {
  readonly label: string;
  readonly items: readonly string[];
}

export interface ResumeProject {
  readonly name: string;
  readonly blurb: string;
  readonly link?: string;
}

export interface ResumeData {
  readonly contact: ResumeContact;
  readonly summary: string;
  readonly experience: readonly ResumeRole[];
  readonly education: readonly ResumeEducation[];
  readonly skills: readonly ResumeSkillGroup[];
  readonly projects: readonly ResumeProject[];
  /** ISO date. Shown so a reader knows how current this is. */
  readonly updated: string;
}

export const resume: ResumeData = {
  contact: {
    name: 'Akshay Gaitonde',
    headline: 'Software Engineer — platform, performance, security',
    location: 'Austin, Texas',
    email: 'hello@example.com',
    site: 'https://example.com',
  },

  summary:
    'Engineer working across the stack with a bias toward infrastructure and security. ' +
    'I care about request paths, cache behaviour and trust boundaries, and about systems ' +
    'small enough that one person can hold the whole thing in their head.',

  experience: [
    {
      title: 'Senior Software Engineer',
      org: 'Company Name',
      start: '2023',
      end: '',
      location: 'Austin, TX',
      bullets: [
        'Cut p95 latency on the primary read path by 40% by restructuring the cache key space ' +
          'and eliminating a per-request fan-out that had grown unnoticed over two years.',
        'Designed and shipped the service-to-service authentication layer now used by every ' +
          'internal component, replacing a shared static token.',
        'Introduced performance budgets enforced in CI; bundle size has not regressed since.',
        'Mentored three engineers and rewrote the on-call runbook around what actually pages.',
      ],
      tech: ['TypeScript', 'Go', 'Postgres', 'Redis', 'Kubernetes'],
    },
    {
      title: 'Software Engineer',
      org: 'Another Company',
      start: '2021',
      end: '2023',
      location: 'Remote',
      bullets: [
        'Built the internal tooling platform used daily by 200+ employees, from an empty repo.',
        'Led a phased extraction of billing from the monolith with no customer-visible downtime.',
        'Added structured logging and tracing across the fleet, reducing mean time to diagnose ' +
          'from hours to minutes.',
      ],
      tech: ['TypeScript', 'React', 'Python', 'AWS', 'Terraform'],
    },
  ],

  education: [
    {
      credential: 'B.S. Computer Science',
      institution: 'University Name',
      year: '2021',
      detail: 'Focus on distributed systems and cryptography.',
    },
  ],

  skills: [
    { label: 'Languages', items: ['TypeScript', 'Go', 'Python', 'C', 'SQL', 'Bash'] },
    { label: 'Infrastructure', items: ['Cloudflare Workers', 'Linux', 'Docker', 'Terraform', 'Postgres', 'SQLite'] },
    { label: 'Security', items: ['Applied cryptography', 'WebAuthn', 'Threat modelling', 'CSP and browser security'] },
    { label: 'Practice', items: ['Performance engineering', 'Observability', 'Incident response', 'Code review'] },
  ],

  projects: [
    {
      name: 'Vault',
      blurb: 'End-to-end encrypted family location sharing. The server holds no decryption keys.',
      link: 'https://example.com/projects/vault',
    },
    {
      name: 'Homelab Hub',
      blurb: 'Private infrastructure dashboard fed by an outbound-only agent. No inbound ports.',
      link: 'https://example.com/projects/homelab-hub',
    },
  ],

  updated: '2026-09-01',
};

/**
 * Sections, in display order.
 *
 * Each is fetched separately and costs its own proof of work, so scraping the
 * whole document costs N times as much as scraping one piece. Splitting more
 * finely raises the attacker's cost and the honest reader's latency in equal
 * measure; five is the point where that stopped feeling worth it.
 */
export const RESUME_SECTION_COUNT = 5;

/**
 * Serialise one section as positional tuples rather than keyed objects.
 *
 * `["r", "Senior Software Engineer", "Company", ...]` is meaningfully harder to
 * consume automatically than `{"title": ..., "org": ...}` — a scraper has to
 * reverse the layout instead of reading field names. This is a small obstacle,
 * not a security control, and it is listed as such in docs/RESUME-PRIVACY.md.
 */
export function serialiseSection(index: number): unknown[] {
  switch (index) {
    case 0:
      return [
        'h',
        resume.contact.name,
        resume.contact.headline,
        resume.contact.location,
        resume.contact.email ?? '',
        resume.contact.site ?? '',
        resume.summary,
        resume.updated,
      ];

    case 1:
    case 2: {
      // Experience is split across two sections so the largest block is not
      // one expensive request that yields the whole career history.
      const half = Math.ceil(resume.experience.length / 2);
      const slice = index === 1 ? resume.experience.slice(0, half) : resume.experience.slice(half);
      return [
        'x',
        slice.map((role) => [
          role.title,
          role.org,
          role.start,
          role.end,
          role.location ?? '',
          role.bullets,
          role.tech ?? [],
        ]),
      ];
    }

    case 3:
      return [
        's',
        resume.skills.map((g) => [g.label, g.items]),
        resume.education.map((e) => [e.credential, e.institution, e.year, e.detail ?? '']),
      ];

    case 4:
      return ['p', resume.projects.map((p) => [p.name, p.blurb, p.link ?? ''])];

    default:
      return [];
  }
}
