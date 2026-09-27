/**
 * Router, request context and response helpers.
 *
 * Hand-written, about 150 lines. A framework would give us middleware
 * composition we do not need and a dependency whose update cadence we would
 * have to track — on a Worker whose entire job is to be a security boundary.
 */

import { fromBase64Url } from '../shared/encoding';
import type { ApiErrorCode, ApiResponse, SessionInfo } from '../shared/types';

// ------------------------------------------------------------------ context

export interface Ctx {
  readonly request: Request;
  readonly env: Env;
  readonly exec: ExecutionContext;
  readonly url: URL;
  /** Path parameters captured by the matched route. */
  readonly params: Readonly<Record<string, string>>;
  /** Resolved lazily by `requireSession`; null until then. */
  session: SessionInfo | null;
  /**
   * Best available client identity for rate limiting. `CF-Connecting-IP` is
   * set by Cloudflare and cannot be spoofed by the client, unlike
   * `X-Forwarded-For`, which is why that header is never consulted.
   */
  readonly clientId: string;
}

// ------------------------------------------------------------------- router

export type Handler = (ctx: Ctx) => Promise<Response> | Response;

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';

interface Route {
  readonly method: Method;
  /** Split path where `:name` captures a segment and `*` captures the rest. */
  readonly segments: readonly string[];
  readonly handler: Handler;
}

export class Router {
  readonly #routes: Route[] = [];

  add(method: Method, pattern: string, handler: Handler): this {
    this.#routes.push({ method, segments: splitPath(pattern), handler });
    return this;
  }

  get(p: string, h: Handler): this { return this.add('GET', p, h); }
  post(p: string, h: Handler): this { return this.add('POST', p, h); }
  put(p: string, h: Handler): this { return this.add('PUT', p, h); }
  delete(p: string, h: Handler): this { return this.add('DELETE', p, h); }

  /**
   * Find a handler. Returns `null` for no path match and a 405 for a path
   * match with the wrong method — the distinction matters, because a silent
   * 404 on a typo'd method is a genuinely annoying half hour.
   */
  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null | 'method' {
    const parts = splitPath(pathname);
    let pathMatched = false;

    for (const route of this.#routes) {
      const params = matchSegments(route.segments, parts);
      if (params === null) continue;
      pathMatched = true;
      if (route.method === method || (method === 'HEAD' && route.method === 'GET')) {
        return { handler: route.handler, params };
      }
    }
    return pathMatched ? 'method' : null;
  }
}

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

function matchSegments(
  pattern: readonly string[],
  actual: readonly string[]
): Record<string, string> | null {
  const params: Record<string, string> = {};

  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]!;

    if (p === '*') {
      params['rest'] = actual.slice(i).join('/');
      return params;
    }
    if (i >= actual.length) return null;

    if (p.startsWith(':')) {
      const value = actual[i]!;
      // Reject empty and over-long segments before a handler ever sees them.
      if (value.length === 0 || value.length > 128) return null;
      params[p.slice(1)] = value;
      continue;
    }
    if (p !== actual[i]) return null;
  }

  return pattern.length === actual.length ? params : null;
}

// ---------------------------------------------------------------- responses

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  // API responses are per-session and must never be cached anywhere.
  'cache-control': 'no-store',
} as const;

export function json<T>(data: T, init: ResponseInit = {}): Response {
  const body: ApiResponse<T> = { ok: true, data };
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { ...JSON_HEADERS, ...init.headers },
  });
}

const STATUS_FOR_CODE: Readonly<Record<ApiErrorCode, number>> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  proof_required: 428,
  proof_invalid: 400,
  token_expired: 401,
  token_replayed: 409,
  payload_too_large: 413,
  unsupported: 501,
  internal: 500,
};

/**
 * Error responses carry a stable code and a short message.
 *
 * Messages are written for a developer reading a network tab, and deliberately
 * never include internal detail — no stack traces, no SQL, no key ids. An
 * error body is attacker-visible output.
 */
export function fail(
  error: ApiErrorCode,
  message: string,
  extra: { retryAfter?: number; status?: number } = {}
): Response {
  const status = extra.status ?? STATUS_FOR_CODE[error];
  const headers: Record<string, string> = { ...JSON_HEADERS };
  if (extra.retryAfter !== undefined) headers['retry-after'] = String(Math.ceil(extra.retryAfter));

  const body = {
    ok: false as const,
    error,
    message,
    ...(extra.retryAfter !== undefined && { retryAfter: extra.retryAfter }),
  };
  return new Response(JSON.stringify(body), { status, headers });
}

/** Thrown by handlers; converted to a response by the entry point. */
export class HttpError extends Error {
  readonly code: ApiErrorCode;
  readonly retryAfter: number | undefined;

  // Explicit fields rather than parameter properties: those are the one piece
  // of TypeScript that cannot be erased, so they break every strip-only
  // runtime — Node's `--experimental-strip-types` included, which is what runs
  // this repo's tests.
  constructor(code: ApiErrorCode, message: string, retryAfter?: number) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
    this.retryAfter = retryAfter;
  }

  toResponse(): Response {
    return fail(this.code, this.message, this.retryAfter !== undefined ? { retryAfter: this.retryAfter } : {});
  }
}

// -------------------------------------------------------------- body parsing

const MAX_JSON_BYTES = 128 * 1024;

/**
 * Read and parse a JSON body with a hard size cap.
 *
 * `request.json()` will happily buffer whatever arrives. Checking
 * `content-length` alone is not enough — it is client-supplied and absent on
 * chunked requests — so the body is read as text and measured.
 */
export async function readJson<T>(request: Request, maxBytes = MAX_JSON_BYTES): Promise<T> {
  const declared = request.headers.get('content-length');
  if (declared && Number(declared) > maxBytes) {
    throw new HttpError('payload_too_large', 'Request body is too large.');
  }

  const text = await request.text();
  if (text.length > maxBytes) {
    throw new HttpError('payload_too_large', 'Request body is too large.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError('bad_request', 'Request body is not valid JSON.');
  }

  // Every endpoint takes an object. Without this, a body of `null` or `42`
  // parses fine and the handler's first `input.field` throws a TypeError —
  // a client mistake reported as a server fault.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError('bad_request', 'Request body must be a JSON object.');
  }
  return parsed as T;
}

/**
 * Decode a base64url field from client input, or fail with a 400.
 *
 * Client-supplied encodings are the most common way a bad request turns into
 * a 500 here, so every one goes through this rather than calling
 * `fromBase64Url` directly and hoping the input is well formed.
 */
export function decodeField(
  value: unknown,
  field: string,
  limits: { maxChars?: number; bytes?: number } = {}
): Uint8Array {
  const maxChars = limits.maxChars ?? 8192;
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars) {
    throw new HttpError('bad_request', `${field} must be a base64url string.`);
  }
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(value);
  } catch {
    throw new HttpError('bad_request', `${field} is not valid base64url.`);
  }
  if (limits.bytes !== undefined && bytes.length !== limits.bytes) {
    throw new HttpError('bad_request', `${field} must be ${limits.bytes} bytes.`);
  }
  return bytes;
}

/**
 * True for a D1 unique-constraint violation.
 *
 * The check-then-insert pattern (SELECT, then INSERT if absent) has a race: two
 * requests can both pass the SELECT. The constraint is what actually holds,
 * and this lets the loser get a 409 instead of a 500.
 */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(error.message);
}

/** Read a binary body with a hard cap, for vault uploads. */
export async function readBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length');
  if (declared && Number(declared) > maxBytes) {
    throw new HttpError('payload_too_large', 'Upload exceeds the maximum object size.');
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new HttpError('payload_too_large', 'Upload exceeds the maximum object size.');
  }
  return new Uint8Array(buf);
}

// ---------------------------------------------------------------- client id

export function clientIdFor(request: Request): string {
  // Set by Cloudflare's edge, not by the client. `X-Forwarded-For` is
  // attacker-controlled and is deliberately ignored.
  return clientBucket(request.headers.get('cf-connecting-ip') ?? '0.0.0.0');
}

/**
 * The unit rate limits are counted in.
 *
 * IPv4: the address. IPv6: the /64 prefix. An ISP hands one customer a whole
 * /64 (18 quintillion addresses), and devices rotate through it for privacy,
 * so per-address counting would let a single machine dodge every limit by
 * changing address — and would also invalidate a resume ticket halfway
 * through when a phone rotated its temporary address.
 *
 * The flip side, many people behind one IPv4 address (campus Wi-Fi, an
 * office), is handled by sizing the limits for a full room, not here.
 */
export function clientBucket(ip: string): string {
  const address = ip.trim().toLowerCase();

  // IPv4-mapped IPv6 (::ffff:203.0.113.7) is an IPv4 client.
  const mapped = /^[0:]*:ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped) return mapped[1]!;
  if (!address.includes(':')) return address;

  const groups = expandIpv6(address);
  if (!groups) return address; // Unparseable: count it as itself.
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** Eight 16-bit groups, lower-case and unpadded, or null if malformed. */
function expandIpv6(address: string): string[] | null {
  const withoutZone = address.split('%')[0]!;
  const halves = withoutZone.split('::');
  if (halves.length > 2) return null;

  const parse = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;

  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.replace(/^0+(?=.)/, ''));
}
