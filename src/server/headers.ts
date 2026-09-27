/**
 * Security headers.
 *
 * Applied to every response the Worker produces. Static assets get the same
 * policy from `public/_headers`, which the build generates so the two cannot
 * drift — see scripts/gen-headers.mjs.
 *
 * The CSP is built per response rather than being one constant, because three
 * routes genuinely need different policies and giving all of them the loosest
 * one would defeat the exercise.
 */

export type CspProfile =
  /** Every public page. No scripts beyond our own bundles. */
  | 'default'
  /** Demo pages: may embed the sandbox frame and fetch WebAssembly. */
  | 'demos'
  /** The sandbox document itself: needs eval, must not be framed by others. */
  | 'sandbox'
  /** JSON APIs, which should render nothing under any circumstances. */
  | 'api';

export interface CspOptions {
  /** SHA-256 hashes of permitted inline scripts, e.g. `sha256-abc...`. */
  readonly scriptHashes?: readonly string[];
  /** Extra origins the Python runtime may be fetched from. */
  readonly runtimeOrigins?: readonly string[];
  readonly reportUri?: string;
}

/**
 * `style-src-attr 'unsafe-inline'` is the one concession in this policy.
 *
 * Shiki emits per-token colours as inline `style` attributes; there is no
 * configuration that produces class-based output without shipping a
 * theme-specific stylesheet per theme. Scoping the exception to *attributes*
 * keeps `<style>` elements blocked entirely, which is the more dangerous of
 * the two — injected style elements enable CSS-selector-based exfiltration of
 * attribute values, and attribute-only injection does not.
 */
export function buildCsp(profile: CspProfile, options: CspOptions = {}): string {
  const scriptSrc = ["'self'", ...(options.scriptHashes ?? [])];
  const connectSrc = ["'self'"];
  const workerSrc = ["'self'"];
  const frameSrc = ["'none'"];
  const childSrc = ["'none'"];

  if (profile === 'demos') {
    // The sandbox frame is same-origin; the `sandbox` attribute on the iframe
    // is what actually isolates it.
    frameSrc.length = 0;
    frameSrc.push("'self'");
    childSrc.length = 0;
    childSrc.push("'self'");
    connectSrc.push(...(options.runtimeOrigins ?? []));
  }

  if (profile === 'sandbox') {
    // User code has to be compiled at runtime. This document has an opaque
    // origin (courtesy of the parent's `sandbox` attribute), holds no
    // credentials, and can reach nothing of ours — so `unsafe-eval` here buys
    // an attacker the ability to run code in a box built for running code.
    scriptSrc.push("'unsafe-eval'", "'wasm-unsafe-eval'");
    connectSrc.push(...(options.runtimeOrigins ?? []));
    scriptSrc.push(...(options.runtimeOrigins ?? []));
  }

  if (profile === 'demos') {
    scriptSrc.push("'wasm-unsafe-eval'");
  }

  const directives: Record<string, string[] | null> = {
    'default-src': ["'none'"],
    'script-src': scriptSrc,
    'style-src': ["'self'"],
    'style-src-attr': ["'unsafe-inline'"],
    'img-src': ["'self'", 'data:'],
    'font-src': ["'self'"],
    'connect-src': connectSrc,
    'worker-src': workerSrc,
    'frame-src': frameSrc,
    'child-src': childSrc,
    'manifest-src': ["'self'"],
    'media-src': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
    'frame-ancestors': ["'none'"],
    'upgrade-insecure-requests': [],
  };

  if (profile === 'api') {
    // A JSON endpoint should be inert if it is ever rendered as a document.
    directives['script-src'] = ["'none'"];
    directives['style-src'] = ["'none'"];
    directives['style-src-attr'] = null;
    directives['img-src'] = ["'none'"];
    directives['connect-src'] = ["'none'"];
    directives['worker-src'] = ["'none'"];
  }

  if (profile === 'sandbox') {
    // The sandbox may only ever be framed by us.
    directives['frame-ancestors'] = ["'self'"];
  }

  if (options.reportUri) {
    directives['report-uri'] = [options.reportUri];
  }

  return Object.entries(directives)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => (v!.length > 0 ? `${k} ${v!.join(' ')}` : k))
    .join('; ');
}

export interface SecurityHeaderOptions extends CspOptions {
  readonly profile?: CspProfile;
  /** Adds `noindex`, for the resume and every private route. */
  readonly noindex?: boolean;
  /** Enables SharedArrayBuffer. Only set where a runtime needs it. */
  readonly crossOriginIsolated?: boolean;
}

/**
 * Apply the standard header set to a response.
 *
 * Returns a new Response because header objects on responses returned from
 * `fetch()` (including `env.ASSETS.fetch`) are immutable.
 */
export function withSecurityHeaders(response: Response, options: SecurityHeaderOptions = {}): Response {
  const profile = options.profile ?? 'default';
  const headers = new Headers(response.headers);

  headers.set('content-security-policy', buildCsp(profile, options));

  // Transport. Two years, subdomains included. Only add `preload` once you are
  // certain, because getting off the preload list takes months.
  headers.set('strict-transport-security', 'max-age=63072000; includeSubDomains');

  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  headers.set('x-frame-options', 'DENY');

  // Deny every powerful feature by default. Geolocation is granted only on the
  // family routes, where it is the entire point — see `allowGeolocation`.
  headers.set(
    'permissions-policy',
    [
      'accelerometer=()',
      'autoplay=()',
      'camera=()',
      'display-capture=()',
      'encrypted-media=()',
      'fullscreen=(self)',
      'geolocation=()',
      'gyroscope=()',
      'magnetometer=()',
      'microphone=()',
      'midi=()',
      'payment=()',
      'usb=()',
      'xr-spatial-tracking=()',
      'interest-cohort=()',
      'browsing-topics=()',
    ].join(', ')
  );

  // Cross-origin isolation. COOP/CORP are cheap and always correct here;
  // COEP is opt-in because it breaks any cross-origin subresource that does
  // not send CORP, which includes the Pyodide CDN.
  headers.set('cross-origin-opener-policy', 'same-origin');
  headers.set('cross-origin-resource-policy', 'same-origin');
  if (options.crossOriginIsolated) {
    headers.set('cross-origin-embedder-policy', 'require-corp');
  }

  if (options.noindex) {
    headers.set('x-robots-tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
  }

  // Never leak infrastructure detail.
  headers.delete('server');
  headers.delete('x-powered-by');

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Permissions-Policy override for the family routes.
 *
 * Geolocation is delegated to this origin only. Without this the browser
 * refuses `getCurrentPosition` outright, and the failure surfaces as a generic
 * permission denial that looks like the user said no.
 */
export function allowGeolocation(response: Response): Response {
  const headers = new Headers(response.headers);
  const current = headers.get('permissions-policy') ?? '';
  headers.set('permissions-policy', current.replace('geolocation=()', 'geolocation=(self)'));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
