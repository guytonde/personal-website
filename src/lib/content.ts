/**
 * Build-time helpers over the blog collection.
 *
 * Everything here runs during `astro build` and disappears. Nothing in this
 * module may be imported from `src/client/` — it would drag `astro:content`
 * into a browser bundle.
 */

import { getCollection, type CollectionEntry } from 'astro:content';
import { readingTime } from './reading-time';

export type Post = CollectionEntry<'blog'>;

/**
 * Minutes to read. Derived from the raw Markdown body, so an index page and a
 * post page always agree.
 */
export function postReadingMinutes(post: Post): number {
  return readingTime(post.body ?? '').minutes;
}

const isPublishable = (post: Post): boolean =>
  post.data.draft !== true && post.data.published.getTime() <= Date.now();

/**
 * Published posts, newest first.
 *
 * Drafts and future-dated posts are filtered here rather than at each call
 * site so a new page cannot accidentally leak one into the feed or sitemap.
 * Pass `includeDrafts` only from a dev-only route.
 */
export async function getPosts(options: { includeDrafts?: boolean } = {}): Promise<Post[]> {
  const all = await getCollection('blog', options.includeDrafts ? undefined : isPublishable);
  return all.sort((a, b) => b.data.published.getTime() - a.data.published.getTime());
}

export interface TagCount {
  readonly tag: string;
  readonly count: number;
}

export async function getTags(): Promise<TagCount[]> {
  const posts = await getPosts();
  const counts = new Map<string, number>();
  for (const post of posts) {
    for (const tag of post.data.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export async function getPostsByTag(tag: string): Promise<Post[]> {
  const posts = await getPosts();
  return posts.filter((p) => p.data.tags.includes(tag));
}

export const postUrl = (post: Post): string => `/blog/${post.id}`;

/** Stable, locale-independent date rendering. `toLocaleDateString` on the
 *  server and in the browser can disagree, which is a hydration-free way to
 *  still produce inconsistent output between environments. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDate(date: Date): string {
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

export function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** "Sep 5" — for lists already grouped under a year. */
export function formatShortDate(date: Date): string {
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

export interface YearGroup {
  readonly year: number;
  readonly posts: readonly Post[];
}

/** Posts grouped by publication year, keeping the incoming (newest-first) order. */
export function groupByYear(posts: readonly Post[]): YearGroup[] {
  const groups: { year: number; posts: Post[] }[] = [];
  for (const post of posts) {
    const year = post.data.published.getUTCFullYear();
    const last = groups.at(-1);
    if (last?.year === year) last.posts.push(post);
    else groups.push({ year, posts: [post] });
  }
  return groups;
}
