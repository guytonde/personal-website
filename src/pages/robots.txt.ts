import type { APIRoute } from 'astro';
import { site } from '../config/site';

/**
 * robots.txt is a request, not a control.
 *
 * Every rule below is advisory: a crawler that ignores it faces no obstacle.
 * The rules that are actually enforced live in the Worker (rate limiting,
 * proof-of-work, noindex headers) and in Cloudflare's WAF. This file exists so
 * that well-behaved crawlers — which are the overwhelming majority of traffic —
 * stay out of the places they should not be, and so that the intent is on the
 * record for the ones that do not.
 *
 * See docs/RESUME-PRIVACY.md for why the resume is disallowed here *and*
 * defended at the edge.
 */

const AI_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-Web',
  'anthropic-ai',
  'Google-Extended',
  'Applebot-Extended',
  'PerplexityBot',
  'Bytespider',
  'CCBot',
  'Diffbot',
  'FacebookBot',
  'meta-externalagent',
  'Amazonbot',
  'cohere-ai',
  'Omgilibot',
  'ImagesiftBot',
  'Timpibot',
  'YouBot',
];

/** Private or machine-only areas. Disallowed for every agent. */
const PRIVATE_PATHS = ['/api/', '/hub', '/family', '/resume', '/sandbox'];

export const GET: APIRoute = () => {
  const lines: string[] = [
    '# Public pages are free to crawl and to quote with attribution.',
    '# The resume is not; see the note at the bottom of this file.',
    '',
    'User-agent: *',
    ...PRIVATE_PATHS.map((p) => `Disallow: ${p}`),
    'Allow: /',
    '',
    '# Training-corpus and answer-engine crawlers. Advisory only.',
    '',
    ...AI_CRAWLERS.flatMap((ua) => [`User-agent: ${ua}`, 'Disallow: /', '']),
    `Sitemap: ${new URL('/sitemap.xml', site.url).href}`,
    '',
    '# The resume is served as encrypted sections that require a proof-of-work',
    '# solution per request, rate limited per client. A browser can read it. An',
    '# automated bulk crawler will find it expensive. Neither of those facts is',
    '# a secrecy claim — see /about for how to just ask me for a copy.',
    '',
  ];

  return new Response(lines.join('\n'), {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=86400',
    },
  });
};
