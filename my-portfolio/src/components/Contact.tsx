// components/Contact.tsx
'use client';
import { motion } from 'framer-motion';

const links = [
  { label: 'Email',    href: 'mailto:you@example.com' },
  { label: 'GitHub',   href: 'https://github.com/yourusername' },
  { label: 'LinkedIn', href: 'https://linkedin.com/in/yourusername' },
  { label: 'Twitter',  href: 'https://twitter.com/yourusername' },
];

export default function Contact() {
  return (
    <section id="contact">
      <hr className="divider" />
      <div className="section text-center">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-80px' }}
          transition={{ duration: 0.7 }}
        >
          <p className="section-label">Contact</p>
          <h2 className="section-title mb-4">Let's build something.</h2>
          <p className="text-zinc-500 mb-10 max-w-sm mx-auto text-sm leading-relaxed">
            I'm open to full-time roles, freelance projects, and interesting conversations.
          </p>
          <div className="flex gap-6 justify-center flex-wrap">
            {links.map(l => (
              <a key={l.label} href={l.href} target="_blank" rel="noopener noreferrer"
                className="text-sm text-zinc-500 hover:text-white transition-colors duration-150">
                {l.label} ↗
              </a>
            ))}
          </div>
          <p className="mt-16 text-xs text-zinc-700">
            Built with Next.js · Deployed on Cloudflare Pages
          </p>
        </motion.div>
      </div>
    </section>
  );
}
