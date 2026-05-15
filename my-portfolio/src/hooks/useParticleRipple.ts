// hooks/useParticleRipple.ts
import { useEffect, MutableRefObject } from 'react';

export function useParticleRipple(
    canvasRef: MutableRefObject<HTMLCanvasElement | null>)
{
  useEffect(() => {
    console.log('[useParticleRipple] effect running, canvas:', canvasRef.current);
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.imageSmoothingEnabled = false;

    let animId: number;
    let running = false;
    const dpr = window.devicePixelRatio || 1;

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
      const scrollY   = window.scrollY;
      const fadeStart = window.innerHeight * 0.4;
      const fadeEnd   = window.innerHeight * 1.1;
      const progress  = Math.min(Math.max((scrollY - fadeStart) / (fadeEnd - fadeStart), 0), 1);
      canvas.style.opacity = String(1 - progress * 0.92);
    };
    window.addEventListener('scroll', onScroll, { passive: true });

    const RINGS    = 22;
    const PER_RING = 38;
    const DOT_SIZE = 2;

    interface Particle {
      ring: number;
      baseAngle: number;
      angleJitter: number;
      radiusJitter: number;
      speedMult: number;
      wavePhaseMult: number;
      waveAmpMult: number;
      alphaBase: number;
      dotSize: number;
    }

    const particles: Particle[] = [];
    for (let r = 0; r < RINGS; r++) {
      for (let i = 0; i < PER_RING; i++) {
        particles.push({
          ring: r,
          baseAngle:     (i / PER_RING) * Math.PI * 2,
          angleJitter:   (Math.random() - 0.5) * (Math.PI / PER_RING) * 3.5,
          radiusJitter:  (Math.random() - 0.5) * 28,
          speedMult:     0.7 + Math.random() * 0.65,
          wavePhaseMult: Math.random() * Math.PI * 2,
          waveAmpMult:   0.4 + Math.random() * 1.2,
          alphaBase:     0.3 + Math.random() * 0.55,
          dotSize:       Math.random() < 0.25 ? 1 : 2,
        });
      }
    }
    for (let i = 0; i < 60; i++) {
      particles.push({
        ring:          Math.random() * RINGS,
        baseAngle:     Math.random() * Math.PI * 2,
        angleJitter:   (Math.random() - 0.5) * Math.PI,
        radiusJitter:  (Math.random() - 0.5) * 60,
        speedMult:     0.2 + Math.random() * 0.5,
        wavePhaseMult: Math.random() * Math.PI * 2,
        waveAmpMult:   0.1 + Math.random() * 0.5,
        alphaBase:     0.1 + Math.random() * 0.25,
        dotSize:       1,
      });
    }

    const INNER_RADIUS = 40;
    const RING_GAP     = 52;
    const ORBIT_SPEED  = 0.003;
    const WAVE_AMP     = 18;
    const WAVE_FREQ    = 2.5;
    const WAVE_SPEED   = 0.04;

    let time = 0;
    let last = 0;
    const FRAME_MS = 1000 / 50;

    const draw = (now: number) => {
      animId = requestAnimationFrame(draw);
      if (now - last < FRAME_MS) return;
      last = now;
      time += 1;

      const w = window.innerWidth;
      const h = window.innerHeight;
      const cx = w / 2;
      const cy = h / 2;

      ctx.clearRect(0, 0, w, h);

      for (const p of particles) {
        const baseRadius = INNER_RADIUS + p.ring * RING_GAP + p.radiusJitter;
        const ripple     = Math.sin(p.ring * WAVE_FREQ - time * WAVE_SPEED + p.wavePhaseMult) * WAVE_AMP * p.waveAmpMult;
        const r          = baseRadius + ripple;
        const angle      = p.baseAngle + p.angleJitter + time * ORBIT_SPEED * p.speedMult;

        const x = Math.round(cx + Math.cos(angle) * r);
        const y = Math.round(cy + Math.sin(angle) * r);

        const ringFade = 1 - (p.ring / RINGS) * 0.5;
        const alpha    = p.alphaBase * ringFade;

        ctx.fillStyle = `rgba(210, 210, 255, ${alpha})`;
        ctx.fillRect(x, y, p.dotSize, p.dotSize);
      }
    };

    const start = () => {
      if (running) return;
      running = true;
      animId = requestAnimationFrame(draw);
    };

    const stop = () => {
      running = false;
      cancelAnimationFrame(animId);
    };

    // Restart loop if page is restored from bfcache
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        resize();
        start();
      }
    };

    // Pause when tab is hidden, restart when visible — also handles
    // some back-navigation cases where visibility changes
    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        start();
      }
    };

    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibilityChange);

    start();

    return () => {
      console.log('[useParticleRipple] cleanup running');
      stop();
      window.removeEventListener('resize', resize);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [canvasRef]);
}
