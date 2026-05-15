// components/BlogIndexClient.tsx
'use client';
import type { PostMeta } from '@/lib/posts';
import BackLink from '@/components/BackLink';

function formatDate(dateStr: string) {
  return new Date(dateStr).toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric',
  });
}

export default function BlogIndexClient({ posts }: { posts: PostMeta[] }) {
  return (
    <main style={{ maxWidth: '680px', margin: '0 auto', padding: '8rem 1.5rem 6rem' }}>
      <BackLink href="/" />

      <p style={{
        fontSize: '0.7rem',
        letterSpacing: '0.18em',
        textTransform: 'uppercase',
        color: '#52525b',
        marginBottom: '0.75rem',
      }}>
        Writing
      </p>
      <h1 style={{
        fontSize: 'clamp(1.6rem, 4vw, 2.4rem)',
        fontWeight: 700,
        letterSpacing: '-0.03em',
        color: '#f4f4f5',
        marginBottom: '3rem',
      }}>
        All Posts
      </h1>

      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {posts.map((post, i) => (
          <button
            key={post.slug}
            onClick={() => { window.location.href = `/blog/${post.slug}`; }}
            style={{
              display: 'block',
              width: '100%',
              textAlign: 'left',
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              fontFamily: 'inherit',
              color: 'inherit',
            }}
          >
            <article
              style={{
                padding: '1.75rem 0',
                borderBottom: '1px solid rgba(255,255,255,0.07)',
                display: 'grid',
                gridTemplateColumns: '140px 1fr',
                gap: '1.5rem',
                transition: 'opacity 0.15s ease',
              }}
              onMouseEnter={e => (e.currentTarget.style.opacity = '0.7')}
              onMouseLeave={e => (e.currentTarget.style.opacity = '1')}
            >
              <time style={{
                fontSize: '0.75rem',
                color: '#52525b',
                paddingTop: '0.2rem',
                fontVariantNumeric: 'tabular-nums',
              }}>
                {formatDate(post.date)}
              </time>
              <div>
                <h2 style={{
                  fontSize: '1rem',
                  fontWeight: 600,
                  color: '#f4f4f5',
                  marginBottom: '0.4rem',
                  lineHeight: 1.4,
                }}>
                  {post.title}
                </h2>
                <p style={{
                  fontSize: '0.875rem',
                  color: '#71717a',
                  lineHeight: 1.6,
                  marginBottom: '0.75rem',
                }}>
                  {post.excerpt}
                </p>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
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
              </div>
            </article>
          </button>
        ))}
      </div>
    </main>
  );
}
