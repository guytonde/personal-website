import type { Metadata } from 'next';
import { Geist } from 'next/font/google';
import Navbar from '@/components/Navbar';
import ParticleLayer from '@/components/ParticleLayer';
import 'katex/dist/katex.min.css';
import './globals.css';

const geist = Geist({ subsets: ['latin'], variable: '--font-sans' });

export const metadata: Metadata = {
  title: 'Your Name — Developer',
  description: 'Portfolio & resume of Your Name, full-stack developer.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark scroll-smooth">
      <body className={`${geist.variable} bg-[#09090b] text-zinc-100 antialiased`}>
        <ParticleLayer />
        <Navbar />
        {children}
      </body>
    </html>
  );
}
