// @ts-check
import { defineConfig } from 'astro/config';
import { satteri } from '@astrojs/markdown-satteri';
import { mathPlugin } from './src/lib/markdown/math.ts';
import { figurePlugin, imageSizesPlugin } from './src/lib/markdown/images.ts';

const site = process.env.PUBLIC_SITE_URL;

/** Where `wrangler dev` listens (wrangler.jsonc → dev.port; scripts/dev.mjs). */
const API_DEV_ORIGIN = 'http://127.0.0.1:8788';

if (!site) {
  console.warn(
    '\n  [config] PUBLIC_SITE_URL is not set. Falling back to http://localhost:8788.\n' +
      '           Canonical URLs, the sitemap and the Atom feed will be wrong in production.\n' +
      '           Set it in .env / your CI environment before deploying.\n'
  );
}

export default defineConfig({
  site: site || 'http://localhost:8788',

  // Everything is prerendered. There is no SSR adapter on purpose: dynamic
  // behaviour lives in worker/index.ts, which we own outright. See docs/ARCHITECTURE.md.
  output: 'static',

  // Trailing slashes are normalised at the edge; keep generated links consistent.
  trailingSlash: 'never',

  build: {
    format: 'directory',
    // Never inline stylesheets. Inline <style> would force `style-src 'unsafe-inline'`
    // into the CSP for every page. One cacheable stylesheet beats a weaker policy.
    inlineStylesheets: 'never',
    assets: '_a',
  },

  image: {
    // Markdown images (`![alt](./images/x.png)` next to a post) are resized
    // into a srcset of WebP files with width/height set, so they neither
    // overshoot a phone's bandwidth nor shift layout while loading.
    // Our own CSS sizes them; Astro's global image styles would be an
    // inline <style> the CSP forbids.
    layout: 'constrained',
    responsiveStyles: false,
    breakpoints: [480, 720, 960, 1440],
  },

  markdown: {
    processor: satteri({
      // $…$, $$…$$ and ```math → MathML at build time. See src/lib/markdown/math.ts.
      features: { math: true },
      mdastPlugins: [mathPlugin, figurePlugin],
      // Captioned images and a `sizes` that matches the column. See src/lib/markdown/images.ts.
      hastPlugins: [imageSizesPlugin],
    }),

    // Shiki runs at build time and emits plain styled HTML: zero syntax-highlighting
    // JavaScript is shipped to the browser.
    shikiConfig: {
      themes: { light: 'vitesse-light', dark: 'vitesse-dark' },
      defaultColor: false,
      wrap: false,
    },
  },

  vite: {
    build: {
      // Anything above this becomes a separate file rather than a data: URI,
      // so it can be cached and covered by the CSP.
      assetsInlineLimit: 0,
      cssMinify: 'lightningcss',
      target: 'es2022',
    },
    server: {
      // `astro dev` only serves the static half; proxy the API to `wrangler dev`
      // so client code can talk to real endpoints. `npm run dev` starts both.
      proxy: {
        '/api': {
          target: API_DEV_ORIGIN,
          changeOrigin: true,
          configure(proxy) {
            // The Worker rejects state-changing requests whose Origin is not
            // its own (CSRF defence, src/server/session.ts). Through this
            // proxy the browser's Origin is Astro's port, so every POST would
            // fail. Rewrite it — for loopback origins only, and only here:
            // production has no proxy and keeps the check intact.
            proxy.on('proxyReq', (proxyReq) => {
              const origin = proxyReq.getHeader('origin');
              if (typeof origin === 'string' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
                proxyReq.setHeader('origin', API_DEV_ORIGIN);
              }
            });
            // Answer with the fix rather than an opaque 500 when the Worker is down.
            proxy.on('error', (_error, _req, res) => {
              if (!('writeHead' in res) || res.headersSent) return;
              res.writeHead(502, { 'content-type': 'application/json' });
              res.end(JSON.stringify({
                ok: false,
                error: {
                  code: 'unavailable',
                  message: `The API (wrangler dev on ${API_DEV_ORIGIN}) is not running. Start the site with \`npm run dev\`, which runs both.`,
                },
              }));
            });
          },
        },
      },
    },
  },

  devToolbar: { enabled: false },
});
