// src/app/blog/page.tsx
import { getAllPosts } from '@/lib/posts';
import BlogIndexClient from '@/components/BlogIndexClient';

export default function BlogIndex() {
  const posts = getAllPosts();
  return <BlogIndexClient posts={posts} />;
}
