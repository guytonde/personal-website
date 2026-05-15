// components/BlogSidebar.tsx
'use client';
import { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import type { PostMeta } from '@/lib/posts';

function formatDate(dateStr: string) {
  return new Date(dateStr).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
  });
}

export default function BlogSidebar({ posts }: { posts: PostMeta[] }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const check = () => setVisible(window.innerWidth >= 1280);
    check();
    window.addEventListener('resize', check, { passive: true });
    return () => window.removeEventListener('resize', check);
  }, []);

  if (!visible) return null;

  return (
    <motion.aside
      initial={{ opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.7, delay: 0.4, ease: [0.16, 1, 0.3, 1] }}
      style={{
        position: 'fixed',
        top: '80px',           // sits below the 60px navbar with breathing room
        right: '1.5rem',
        bottom: '1.5rem',      // never exceeds viewport bottom
        width: '220px',
        zIndex: 40,
        display: 'flex',
        flexDirection: 'column',
        gap: '0',
      }}
    >
      <p style={{
        fontSize: '0.65rem',
        letterSpacing: '0.18em',
        textTransform: 'uppercase',
        color: '#52525b',
        marginBottom: '0.85rem',
        flexShrink: 0,
      }}>
        Writing
      </p>

      <div style={{
        display: 'flex',
        flexDirection: 'column',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
        background: 'rgba(255,255,255,0.03)',
        border: '1px solid rgba(255,255,255,0.07)',
        borderRadius: '10px',
        overflow: 'auto',       // scrollable if posts overflow
        flexShrink: 1,          // shrinks before hitting the bottom
      }}>
        {posts.slice(0, 5).map((post, i) => (
          <button
            key={post.slug}
            onClick={() => { window.location.href = `/blog/${post.slug}`; }}
            style={{
              display: 'block',
              width: '100%',
              textAlign: 'left',
              padding: '0.85rem 1rem',
              borderBottom: i < Math.min(posts.length, 5) - 1
                ? '1px solid rgba(255,255,255,0.05)'
                : 'none',
              background: 'none',
              border: 'none',
              borderBottom: i < Math.min(posts.length, 5) - 1
                ? '1px solid rgba(255,255,255,0.05)'
                : 'none',
              cursor: 'pointer',
              transition: 'background 0.15s ease',
              flexShrink: 0,
              fontFamily: 'inherit',
            }}
            onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.05)')}
            onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
          >
            <p style={{ fontSize: '0.8rem', fontWeight: 500, color: '#d4d4d8', lineHeight: 1.35, marginBottom: '0.3rem' }}>
              {post.title}
            </p>
            <time style={{ fontSize: '0.68rem', color: '#52525b' }}>
              {formatDate(post.date)}
            </time>
          </button>
        ))}
      </div>

      <button
        onClick={() => { window.location.href = '/blog'; }}
        style={{
          marginTop: '0.6rem',
          fontSize: '0.7rem',
          color: '#52525b',
          letterSpacing: '0.05em',
          textAlign: 'right',
          transition: 'color 0.15s ease',
          flexShrink: 0,
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          fontFamily: 'inherit',
          width: '100%',
        }}
        onMouseEnter={e => (e.currentTarget.style.color = '#a1a1aa')}
        onMouseLeave={e => (e.currentTarget.style.color = '#52525b')}
      >
        All posts →
      </button>

    </motion.aside>
  );
}
