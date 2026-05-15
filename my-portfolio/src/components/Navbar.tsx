'use client';
import { useState, useEffect } from 'react';
import { usePathname } from 'next/navigation';

const links = [
  { label: 'About',   href: '/#about'   },
  { label: 'Resume',  href: '/#resume'  },
  { label: 'Blog',    href: '/blog'     },
  { label: 'Contact', href: '/#contact' },
];

export default function Navbar() {
  const [scrolled, setScrolled] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 20);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const handleNav = (e: React.MouseEvent<HTMLAnchorElement>, href: string) => {
    e.preventDefault();
    // If it's an anchor on the home page, just scroll
    if (href.startsWith('/#') && pathname === '/') {
      document.querySelector(href.slice(1))?.scrollIntoView({ behavior: 'smooth' });
    } else {
      // Hard navigate everywhere else so back button always works
      window.location.href = href;
    }
  };

  return (
    <header
      style={{
        position: 'fixed',
        top: 0, left: 0, right: 0,
        zIndex: 50,
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '0 2rem',
        height: '60px',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        backgroundColor: scrolled ? 'rgba(9,9,11,0.8)' : 'rgba(9,9,11,0.4)',
        borderBottom: scrolled ? '1px solid rgba(255,255,255,0.08)' : '1px solid transparent',
        transition: 'background-color 0.3s ease, border-color 0.3s ease',
      }}
    >
      <a
        href="/"
        onClick={e => { e.preventDefault(); window.location.href = '/'; }}
        style={{ color: 'white', textDecoration: 'none', fontWeight: 700, fontSize: '0.95rem', letterSpacing: '-0.02em', cursor: 'pointer' }}
      >
        Akshay
      </a>
      <nav style={{ display: 'flex', gap: '2rem' }}>
        {links.map(({ label, href }) => (
          <a
            key={label}
            href={href}
            onClick={e => handleNav(e, href)}
            style={{
              color: 'rgba(255,255,255,0.55)',
              textDecoration: 'none',
              fontSize: '0.875rem',
              transition: 'color 0.15s ease',
              cursor: 'pointer',
            }}
            onMouseEnter={e => (e.currentTarget.style.color = 'rgba(255,255,255,0.95)')}
            onMouseLeave={e => (e.currentTarget.style.color = 'rgba(255,255,255,0.55)')}
          >
            {label}
          </a>
        ))}
      </nav>
    </header>
  );
}
