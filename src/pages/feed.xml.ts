import type { APIRoute } from 'astro';
import { getPosts, postUrl } from '../lib/content';
import { site } from '../config/site';

/**
 * Atom 1.0 rather than RSS 2.0: dates are unambiguous RFC 3339, content type
 * is declared per entry, and every reader supports it.
 *
 * Summaries only, deliberately. Full-text feeds are the single easiest way for
 * a scraper to obtain a clean corpus of everything you have ever written.
 */

const escapeXml = (s: string): string =>
  s.replace(/[<>&'"]/g, (c) => `&${{ '<': 'lt', '>': 'gt', '&': 'amp', "'": 'apos', '"': 'quot' }[c]};`);

export const GET: APIRoute = async () => {
  const posts = (await getPosts()).slice(0, site.feed.limit);
  const updated = posts[0]?.data.updated ?? posts[0]?.data.published ?? new Date();

  const entries = posts
    .map((post) => {
      const url = new URL(postUrl(post), site.url).href;
      return `  <entry>
    <title>${escapeXml(post.data.title)}</title>
    <link rel="alternate" type="text/html" href="${escapeXml(url)}"/>
    <id>${escapeXml(url)}</id>
    <published>${post.data.published.toISOString()}</published>
    <updated>${(post.data.updated ?? post.data.published).toISOString()}</updated>
    <summary type="text">${escapeXml(post.data.summary)}</summary>
${post.data.tags.map((t) => `    <category term="${escapeXml(t)}"/>`).join('\n')}
  </entry>`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${escapeXml(site.feed.title)}</title>
  <subtitle>${escapeXml(site.feed.description)}</subtitle>
  <link rel="self" type="application/atom+xml" href="${escapeXml(new URL('/feed.xml', site.url).href)}"/>
  <link rel="alternate" type="text/html" href="${escapeXml(site.url)}"/>
  <id>${escapeXml(new URL('/', site.url).href)}</id>
  <updated>${updated.toISOString()}</updated>
  <author><name>${escapeXml(site.name)}</name></author>
  <generator uri="https://astro.build">Astro</generator>
${entries}
</feed>
`;

  return new Response(xml, {
    headers: {
      'content-type': 'application/atom+xml; charset=utf-8',
      'cache-control': 'public, max-age=1800, stale-while-revalidate=86400',
    },
  });
};
