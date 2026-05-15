// components/Resume.tsx
'use client';
import { motion } from 'framer-motion';
import { Badge } from '@/components/ui/badge';

const experience = [
  {
    role: 'Senior Software Engineer',
    company: 'Company Name',
    period: '2023 – Present',
    bullets: [
      'Led migration of monolith to microservices, reducing p95 latency by 40%',
      'Mentored 3 junior engineers and introduced PR review standards',
    ],
  },
  {
    role: 'Software Engineer',
    company: 'Another Company',
    period: '2021 – 2023',
    bullets: [
      'Built internal tooling used by 200+ employees daily',
      'Shipped React component library adopted across 5 product teams',
    ],
  },
];

const skillGroups = [
  { label: 'Frontend',  items: ['React', 'Next.js', 'TypeScript', 'Tailwind CSS'] },
  { label: 'Backend',   items: ['Node.js', 'Python', 'PostgreSQL', 'Redis'] },
  { label: 'Tooling',   items: ['Docker', 'AWS', 'GitHub Actions', 'Cloudflare'] },
];

export default function Resume() {
  return (
    <section id="resume">
      <hr className="divider" />
      <div className="section">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-80px' }}
          transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
        >
          <p className="section-label">Resume</p>
          <h2 className="section-title mb-10">Experience & Skills</h2>

          {/* Timeline */}
          <div className="relative pl-6 border-l border-zinc-800 space-y-10 mb-14">
            {experience.map((job, i) => (
              <motion.div
                key={i}
                initial={{ opacity: 0, x: -12 }}
                whileInView={{ opacity: 1, x: 0 }}
                viewport={{ once: true }}
                transition={{ delay: i * 0.1, duration: 0.5 }}
              >
                {/* Timeline dot */}
                <div className="absolute -left-[5px] mt-1.5 w-2.5 h-2.5 rounded-full
                                bg-zinc-700 border border-zinc-600" />
                <div className="flex items-baseline justify-between flex-wrap gap-2 mb-2">
                  <div>
                    <h3 className="text-white font-semibold">{job.role}</h3>
                    <p className="text-zinc-500 text-sm">{job.company}</p>
                  </div>
                  <span className="text-xs text-zinc-600 font-mono">{job.period}</span>
                </div>
                <ul className="space-y-1.5">
                  {job.bullets.map((b, j) => (
                    <li key={j} className="text-sm text-zinc-400 flex gap-2">
                      <span className="text-zinc-700 mt-0.5">—</span>
                      {b}
                    </li>
                  ))}
                </ul>
              </motion.div>
            ))}
          </div>

          {/* Skills */}
          <div className="space-y-4">
            {skillGroups.map(group => (
              <div key={group.label} className="flex gap-4 items-start flex-wrap">
                <span className="text-xs text-zinc-600 uppercase tracking-widest w-20 pt-1 shrink-0">
                  {group.label}
                </span>
                <div className="flex flex-wrap gap-2">
                  {group.items.map(item => (
                    <Badge key={item} variant="outline"
                      className="border-zinc-800 text-zinc-400 bg-zinc-900/40 text-xs py-1">
                      {item}
                    </Badge>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </motion.div>
      </div>
    </section>
  );
}
