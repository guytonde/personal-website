'use client';
import { motion } from 'framer-motion';
import { Badge } from '@/components/ui/badge';

const skills = ['React', 'TypeScript', 'Node.js', 'Python', 'AWS'];

export default function Hero() {
  return (
    <section
      style={{
        position: 'relative',
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        padding: '80px 1.5rem 2rem', // 80px top = clears the 60px navbar
      }}
    >
      <motion.div
        initial={{ opacity: 0, y: 28 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.9, ease: [0.16, 1, 0.3, 1] }}
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1.25rem' }}
      >
        {/* Available tag */}
        <p style={{
          fontSize: '0.7rem',
          letterSpacing: '0.2em',
          textTransform: 'uppercase',
          color: '#71717a',
          margin: 0,
        }}>
          Available for work
        </p>

        {/* Name — plain white, no gradient clip so it's always visible */}
        <h1 style={{
          fontSize: 'clamp(3rem, 10vw, 7rem)',
          fontWeight: 700,
          letterSpacing: '-0.04em',
          lineHeight: 1,
          color: '#ffffff',
          margin: 0,
        }}>
          Akshay Gaitonde {/* ← change this */}
        </h1>

        {/* Subtitle */}
        <p style={{
          fontSize: 'clamp(1rem, 2vw, 1.2rem)',
          color: '#a1a1aa',
          maxWidth: '460px',
          lineHeight: 1.6,
          margin: 0,
        }}>
          Full-Stack Developer based in Austin, TX.{' '}
          I build fast, thoughtful digital products.
        </p>

        {/* Skill badges */}
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'center' }}>
          {skills.map(s => (
            <Badge key={s} variant="outline"
              className="border-zinc-800 text-zinc-400 bg-zinc-900/50 text-xs py-1">
              {s}
            </Badge>
          ))}
        </div>

        {/* CTA buttons */}
        <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.5rem' }}>
          <a href="/blog" style={{
            padding: '0.6rem 1.5rem',
            background: '#ffffff',
            color: '#000000',
            borderRadius: '9999px',
            fontSize: '0.875rem',
            fontWeight: 600,
            textDecoration: 'none',
            transition: 'background 0.15s ease',
          }}
            onMouseEnter={e => (e.currentTarget.style.background = '#d4d4d8')}
            onMouseLeave={e => (e.currentTarget.style.background = '#ffffff')}
          >
            View Work
          </a>
          <a href="/resume.pdf" target="_blank" rel="noopener noreferrer" style={{
            padding: '0.6rem 1.5rem',
            border: '1px solid #3f3f46',
            color: '#a1a1aa',
            borderRadius: '9999px',
            fontSize: '0.875rem',
            textDecoration: 'none',
            transition: 'border-color 0.15s ease, color 0.15s ease',
          }}
            onMouseEnter={e => { e.currentTarget.style.borderColor = '#71717a'; e.currentTarget.style.color = '#ffffff'; }}
            onMouseLeave={e => { e.currentTarget.style.borderColor = '#3f3f46'; e.currentTarget.style.color = '#a1a1aa'; }}
          >
            Download CV
          </a>
        </div>
      </motion.div>

      {/* Scroll indicator */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 1.4, duration: 0.8 }}
        style={{
          position: 'absolute',
          bottom: '2.5rem',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '0.4rem',
        }}
      >
        <span style={{ fontSize: '0.65rem', color: '#52525b', letterSpacing: '0.2em', textTransform: 'uppercase' }}>
          Scroll
        </span>
        <motion.div
          animate={{ y: [0, 6, 0] }}
          transition={{ repeat: Infinity, duration: 1.6, ease: 'easeInOut' }}
          style={{ width: '1px', height: '2rem', background: 'linear-gradient(to bottom, #52525b, transparent)' }}
        />
      </motion.div>
    </section>
  );
}
