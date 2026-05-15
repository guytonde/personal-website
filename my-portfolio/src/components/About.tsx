// components/About.tsx
'use client';
import { motion } from 'framer-motion';

export default function About() {
  return (
    <section id="about">
      <hr className="divider" />
      <div className="section">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-80px' }}
          transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
        >
          <p className="section-label">About</p>
          <h2 className="section-title mb-8">
            Building things that matter.
          </h2>

          <div className="grid md:grid-cols-2 gap-10 text-zinc-400 text-[0.95rem] leading-relaxed">
            <p>
              I'm a full-stack developer with X years of experience building
              web applications. I care deeply about performance, accessibility,
              and clean code that other developers enjoy working with.
              {/* ← Rewrite this */}
            </p>
            <p>
              Outside of work, you'll find me hiking around Austin, tinkering
              with side projects, or going down rabbit holes about programming
              language design. I'm currently open to full-time and freelance roles.
              {/* ← Rewrite this */}
            </p>
          </div>
        </motion.div>
      </div>
    </section>
  );
}
