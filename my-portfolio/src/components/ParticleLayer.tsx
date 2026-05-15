// components/ParticleLayer.tsx
'use client';
import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

export default function ParticleLayer() {
  const pathname = usePathname();

  useEffect(() => {
    // No particles on blog pages
    if (pathname.startsWith('/blog')) return;

    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:fixed;inset:0;z-index:-10;pointer-events:none;';
    document.body.appendChild(canvas);

    const ctx = canvas.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    let animId: number;
    let running = false;

    const resize = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      canvas.width  = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width  = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.scale(dpr, dpr);
      ctx.imageSmoothingEnabled = false;
    };
    resize();
    window.addEventListener('resize', resize, { passive: true });

    const onScroll = () => {
      const s = window.scrollY;
      const fs = window.innerHeight * 0.4;
      const fe = window.innerHeight * 1.1;
      const p = Math.min(Math.max((s - fs) / (fe - fs), 0), 1);
      canvas.style.opacity = String(1 - p * 0.92);
    };
    window.addEventListener('scroll', onScroll, { passive: true });

    interface P {
      ring: number; baseAngle: number; angleJitter: number;
      radiusJitter: number; speedMult: number; wavePhaseMult: number;
      waveAmpMult: number; alphaBase: number; dotSize: number;
    }
    const RINGS = 22, PER_RING = 38;
    const particles: P[] = [];
    for (let r = 0; r < RINGS; r++) {
      for (let i = 0; i < PER_RING; i++) {
        particles.push({
          ring: r, baseAngle: (i / PER_RING) * Math.PI * 2,
          angleJitter:   (Math.random() - 0.5) * (Math.PI / PER_RING) * 3.5,
          radiusJitter:  (Math.random() - 0.5) * 28,
          speedMult:     0.7  + Math.random() * 0.65,
          wavePhaseMult: Math.random() * Math.PI * 2,
          waveAmpMult:   0.4  + Math.random() * 1.2,
          alphaBase:     0.3  + Math.random() * 0.55,
          dotSize:       Math.random() < 0.25 ? 1 : 2,
        });
      }
    }
    for (let i = 0; i < 60; i++) {
      particles.push({
        ring: Math.random() * RINGS, baseAngle: Math.random() * Math.PI * 2,
        angleJitter: (Math.random() - 0.5) * Math.PI,
        radiusJitter: (Math.random() - 0.5) * 60,
        speedMult: 0.2 + Math.random() * 0.5,
        wavePhaseMult: Math.random() * Math.PI * 2,
        waveAmpMult: 0.1 + Math.random() * 0.5,
        alphaBase: 0.1 + Math.random() * 0.25,
        dotSize: 1,
      });
    }

    let time = 0, last = 0;
    const FRAME_MS = 1000 / 50;
    const INNER = 40, GAP = 52, SPEED = 0.003, AMP = 18, FREQ = 2.5, WSPD = 0.04;

    const draw = (now: number) => {
      animId = requestAnimationFrame(draw);
      if (now - last < FRAME_MS) return;
      last = now; time++;
      const w = window.innerWidth, h = window.innerHeight;
      const cx = w / 2, cy = h / 2;
      ctx.clearRect(0, 0, w, h);
      for (const p of particles) {
        const base = INNER + p.ring * GAP + p.radiusJitter;
        const ripple = Math.sin(p.ring * FREQ - time * WSPD + p.wavePhaseMult) * AMP * p.waveAmpMult;
        const r = base + ripple;
        const angle = p.baseAngle + p.angleJitter + time * SPEED * p.speedMult;
        const x = Math.round(cx + Math.cos(angle) * r);
        const y = Math.round(cy + Math.sin(angle) * r);
        const alpha = p.alphaBase * (1 - (p.ring / RINGS) * 0.5);
        ctx.fillStyle = `rgba(210,210,255,${alpha})`;
        ctx.fillRect(x, y, p.dotSize, p.dotSize);
      }
    };

    const start = () => { if (running) return; running = true; animId = requestAnimationFrame(draw); };
    const stop  = () => { running = false; cancelAnimationFrame(animId); };

    const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) { resize(); start(); } };
    const onVis = () => document.hidden ? stop() : start();

    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVis);
    start();

    return () => {
      stop();
      canvas.remove();
      window.removeEventListener('resize', resize);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [pathname]); // re-runs on every navigation, including browser back

  return null; // renders nothing — never blocks page content
}
