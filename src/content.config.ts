import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

/**
 * Blog posts.
 *
 * The schema is strict on purpose: a typo in a frontmatter key fails the build
 * rather than silently producing a post with no date, which then sorts to the
 * top of the index and the bottom of the feed.
 */
const blog = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/blog' }),
  schema: z
    .object({
      title: z.string().min(1).max(120),
      /** Shown on the index and used as the meta description. */
      summary: z.string().min(1).max(280),
      published: z.coerce.date(),
      updated: z.coerce.date().optional(),
      tags: z.array(z.string().regex(/^[a-z0-9-]+$/)).default([]),
      /** Excluded from the index, feed and sitemap; still reachable by URL. */
      draft: z.boolean().default(false),
      /** Root-relative path to a social image. */
      image: z.string().startsWith('/').optional(),
      /** Set when the post was first published elsewhere. */
      canonical: z.string().url().optional(),
    })
    .strict(),
});

export const collections = { blog };
