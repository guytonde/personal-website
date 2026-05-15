// src/app/blog/[slug]/page.tsx
import { getAllPosts, getPostBySlug } from '@/lib/posts';
import { notFound } from 'next/navigation';
import { MDXRemote } from 'next-mdx-remote/rsc';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import rehypePrettyCode from 'rehype-pretty-code';
import type { PluggableList } from 'unified';
import BackLink from '@/components/BackLink';

export function generateStaticParams() {
  return getAllPosts().map(p => ({ slug: p.slug }));
}

function formatDate(dateStr: string) {
  return new Date(dateStr).toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric',
  });
}

const rehypePlugins: PluggableList = [
  rehypeKatex,
  [rehypePrettyCode, { theme: 'github-dark', keepBackground: true }],
];

const mdxOptions = {
  remarkPlugins: [remarkMath, remarkGfm] as PluggableList,
  rehypePlugins,
};

export default async function PostPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const post = getPostBySlug(slug);
  if (!post) notFound();

  return (
    <main style={{ maxWidth: '680px', margin: '0 auto', padding: '8rem 1.5rem 6rem' }}>
      <BackLink href="/blog" />

      <div style={{ marginBottom: '2.5rem' }}>
        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
          {post.tags.map(tag => (
            <span key={tag} style={{
              fontSize: '0.72rem',
              padding: '0.25rem 0.65rem',
              border: '1px solid #3f3f46',
              borderRadius: '4px',
              color: '#a1a1aa',
              letterSpacing: '0.06em',
              background: 'rgba(255,255,255,0.04)',
            }}>
              {tag}
            </span>
          ))}
        </div>
        <h1 style={{
          fontSize: 'clamp(1.6rem, 4vw, 2.4rem)',
          fontWeight: 700,
          letterSpacing: '-0.03em',
          color: '#f4f4f5',
          lineHeight: 1.2,
          marginBottom: '0.75rem',
        }}>
          {post.title}
        </h1>
        <time style={{ fontSize: '0.8rem', color: '#52525b' }}>
          {formatDate(post.date)}
        </time>
      </div>

      <hr style={{ border: 'none', borderTop: '1px solid rgba(255,255,255,0.07)', marginBottom: '2.5rem' }} />

      <div className="prose-content">
        <MDXRemote source={post.content} options={{ mdxOptions }} />
      </div>
    </main>
  );
}
