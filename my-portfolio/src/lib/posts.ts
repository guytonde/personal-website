import fs from 'fs';
import path from 'path';
import matter from 'gray-matter';
import { cache } from 'react';

export interface PostMeta {
  slug: string;
  title: string;
  date: string;
  excerpt: string;
  tags: string[];
}

export interface Post extends PostMeta {
  content: string;
}

const POSTS_DIR = path.join(process.cwd(), 'src/content/posts');

export const getAllPosts = cache((): PostMeta[] => {
  const files = fs.readdirSync(POSTS_DIR).filter(f => f.endsWith('.mdx'));
  return files
    .map(filename => {
      const slug = filename.replace('.mdx', '');
      const raw  = fs.readFileSync(path.join(POSTS_DIR, filename), 'utf-8');
      const { data } = matter(raw);
      return {
        slug,
        title:   data.title   ?? 'Untitled',
        date:    data.date    ?? '1970-01-01',
        excerpt: data.excerpt ?? '',
        tags:    data.tags    ?? [],
      };
    })
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
});

export const getPostBySlug = cache((slug: string): Post | undefined => {
  const filePath = path.join(POSTS_DIR, `${slug}.mdx`);
  if (!fs.existsSync(filePath)) return undefined;
  const raw = fs.readFileSync(filePath, 'utf-8');
  const { data, content } = matter(raw);
  return {
    slug,
    title:   data.title   ?? 'Untitled',
    date:    data.date    ?? '1970-01-01',
    excerpt: data.excerpt ?? '',
    tags:    data.tags    ?? [],
    content,
  };
});
