// components/Blog.tsx
'use client';
import { motion } from 'framer-motion';
import type { PostMeta } from '@/lib/posts';

function formatDate(dateStr: string) {
  return new Date(dateStr).toLocaleDateString('en-US', {
    year: 'numeric', month: 'long', day: 'numeric',
  });
}

export default function Blog({ posts }: { posts: PostMeta[] }) {
  return (
    <section id="portfolio">
      <hr className="divider" />
      <div className="section">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-80px' }}
          transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
        >
          <p className="section-label">Writing</p>
          <h2 className="section-title mb-10">Blog</h2>

          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {posts.map((post, i) => (
              <motion.a
                key={post.slug}
                href={`/blog/${post.slug}`}
                initial={{ opacity: 0, y: 12 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ delay: i * 0.07, duration: 0.5 }}
                style={{ textDecoration: 'none', color: 'inherit' }}
              >
                <article
                  style={{
                    padding: '1.75rem 0',
                    borderBottom: '1px solid rgba(255,255,255,0.07)',
                    display: 'grid',
                    gridTemplateColumns: '140px 1fr',
                    gap: '1.5rem',
                    cursor: 'pointer',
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
                    <h3 style={{ fontSize: '1rem', fontWeight: 600, color: '#f4f4f5', marginBottom: '0.4rem', lineHeight: 1.4 }}>
                      {post.title}
                    </h3>
                    <p style={{ fontSize: '0.875rem', color: '#71717a', lineHeight: 1.6, marginBottom: '0.75rem' }}>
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
              </motion.a>
            ))}
          </div>
        </motion.div>
      </div>
    </section>
  );
}
