// components/BackLink.tsx
'use client';
import { useRouter } from 'next/navigation';

export default function BackLink({ href = '/' }: { href?: string }) {
  const router = useRouter();

  return (
    <button
      onClick={() => router.push(href)}
      style={{
        fontSize: '0.8rem',
        color: '#52525b',
        textDecoration: 'none',
        letterSpacing: '0.05em',
        display: 'inline-block',
        marginBottom: '3rem',
        transition: 'color 0.15s ease',
        cursor: 'pointer',
        background: 'none',
        border: 'none',
        padding: 0,
        fontFamily: 'inherit',
      }}
      onMouseEnter={e => (e.currentTarget.style.color = '#a1a1aa')}
      onMouseLeave={e => (e.currentTarget.style.color = '#52525b')}
    >
      ← Back
    </button>
  );
}
