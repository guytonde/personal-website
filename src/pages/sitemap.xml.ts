import type { APIRoute } from 'astro';
import { getPosts, getTags, postUrl } from '../lib/content';
import { projects } from '../config/projects';
import { site } from '../config/site';

/**
 * Hand-built rather than using an integration.
 *
 * An integration enumerates whatever routes exist, which is precisely wrong
 * here: /resume is deliberately noindex, and /hub and /family must never
 * appear in a public file. Listing URLs explicitly means a new private route
 * cannot leak into the sitemap by being created.
 */

interface Entry {
  readonly loc: string;
  readonly lastmod?: Date;
  readonly changefreq?: 'daily' | 'weekly' | 'monthly' | 'yearly';
  readonly priority?: string;
}

const escapeXml = (s: string): string =>
  s.replace(/[<>&'"]/g, (c) => `&${{ '<': 'lt', '>': 'gt', '&': 'amp', "'": 'apos', '"': 'quot' }[c]};`);

export const GET: APIRoute = async () => {
  const posts = await getPosts();
  const tags = await getTags();
  const newest = posts[0]?.data.published;

  const entries: Entry[] = [
    { loc: '/', changefreq: 'weekly', priority: '1.0', ...(newest && { lastmod: newest }) },
    { loc: '/about', changefreq: 'monthly', priority: '0.7' },
    { loc: '/blog', changefreq: 'weekly', priority: '0.8', ...(newest && { lastmod: newest }) },
    { loc: '/projects', changefreq: 'monthly', priority: '0.8' },
    ...projects.map((p) => ({ loc: `/projects/${p.slug}`, changefreq: 'monthly' as const, priority: '0.6' })),
    ...posts.map((p) => ({
      loc: postUrl(p),
      lastmod: p.data.updated ?? p.data.published,
      priority: '0.7',
    })),
    ...tags.map((t) => ({ loc: `/blog/tags/${t.tag}`, changefreq: 'weekly' as const, priority: '0.3' })),
  ];

  const body = entries
    .map((e) => {
      const parts = [`    <loc>${escapeXml(new URL(e.loc, site.url).href)}</loc>`];
      if (e.lastmod) parts.push(`    <lastmod>${e.lastmod.toISOString().slice(0, 10)}</lastmod>`);
      if (e.changefreq) parts.push(`    <changefreq>${e.changefreq}</changefreq>`);
      if (e.priority) parts.push(`    <priority>${e.priority}</priority>`);
      return `  <url>\n${parts.join('\n')}\n  </url>`;
    })
    .join('\n');

  return new Response(
    `<?xml version="1.0" encoding="utf-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`,
    {
      headers: {
        'content-type': 'application/xml; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    }
  );
};
