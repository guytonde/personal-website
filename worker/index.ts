/**
 * Worker entry point.
 *
 * Request flow
 * ------------
 * Most requests never reach this code. Static assets are served straight off
 * Cloudflare's asset CDN, so a visitor reading the home page costs zero Worker
 * invocations. Only the prefixes listed in `run_worker_first` in
 * wrangler.jsonc come here:
 *
 *   /api/*     the JSON API
 *   /hub*      private homelab dashboard
 *   /family*   private location app
 *
 * The consequence worth noticing: the private HTML shells are gated *before*
 * any bytes are served. An unauthenticated request for /hub gets a redirect,
 * not a page that then asks the API whether it should have rendered — there is
 * no window in which markup for a private area exists in an anonymous response.
 */

import { Router, clientIdFor, fail, HttpError, type Ctx } from '../src/server/http';
import { allowGeolocation, withSecurityHeaders } from '../src/server/headers';
import { resolveSession, assertSameOrigin } from '../src/server/session';

import * as auth from '../src/server/routes/auth';
import * as hub from '../src/server/routes/hub';
import * as resume from '../src/server/routes/resume';
import * as vault from '../src/server/routes/vault';

export { GateKeeper } from './durable/gatekeeper';
export { FamilyRoom } from './durable/family-room';
export { HomelabHub } from './durable/homelab-hub';

// -------------------------------------------------------------------- routes

const api = new Router()
  // Authentication -----------------------------------------------------------
  .post('/api/auth/register/begin', auth.registerBegin)
  .post('/api/auth/register/finish', auth.registerFinish)
  .post('/api/auth/login/begin', auth.loginBegin)
  .post('/api/auth/login/finish', auth.loginFinish)
  .post('/api/auth/logout', auth.logout)
  .get('/api/auth/session', auth.whoami)
  .post('/api/auth/invites', auth.createInvite)

  // Resume. Short paths; these are hit by the resume page, not by humans.
  .get('/api/r/c', resume.issueChallenge)
  .post('/api/r/s', resume.serveSection)

  // Homelab ------------------------------------------------------------------
  .post('/api/hub/agents', hub.enrolAgent)
  .post('/api/hub/ingest', hub.ingestSnapshot)
  .get('/api/hub/socket', hub.agentSocket)
  .get('/api/hub/view', hub.hubView)
  .get('/api/hub/agents/:agentId/history', hub.agentHistory)

  // Vault --------------------------------------------------------------------
  .post('/api/vault/family', vault.createFamily)
  .get('/api/vault/family', vault.getFamily)
  .post('/api/vault/devices', vault.enrolDevice)
  .get('/api/vault/devices', vault.listDevices)
  .delete('/api/vault/devices/:deviceId', vault.revokeDevice)
  .post('/api/vault/epoch/begin', vault.beginRotation)
  .post('/api/vault/epoch/commit', vault.commitRotation)
  .put('/api/vault/epoch/:epoch/envelope/:deviceId', vault.putEnvelope)
  .get('/api/vault/epoch/:epoch/envelope/:deviceId', vault.getEnvelope)
  .put('/api/vault/objects/:deviceId', vault.putObject)
  .get('/api/vault/manifest', vault.getManifest)
  .get('/api/vault/object/*', vault.getObject)
  .delete('/api/vault/members/:accountId', vault.removeMember);

/** Private HTML areas and the sign-in page they redirect to. */
const PRIVATE_PREFIXES = ['/hub', '/family'] as const;
const SIGN_IN_PATH = '/family/sign-in';

// ------------------------------------------------------------------- handler

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, env, exec, url);
      }
      if (PRIVATE_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) {
        return await handlePrivatePage(request, env, exec, url);
      }
      // `run_worker_first` should mean we never get here, but a
      // misconfiguration should degrade to serving the site, not to a 500.
      return withSecurityHeaders(await env.ASSETS.fetch(request));
    } catch (error) {
      return handleError(error, env, url);
    }
  },
} satisfies ExportedHandler<Env>;

async function handleApi(
  request: Request,
  env: Env,
  exec: ExecutionContext,
  url: URL
): Promise<Response> {
  const matched = api.match(request.method, url.pathname);

  if (matched === null) {
    return apiHeaders(fail('not_found', 'No such endpoint.'));
  }
  if (matched === 'method') {
    return apiHeaders(fail('bad_request', 'Method not allowed for this endpoint.', { status: 405 }));
  }

  // CSRF: rejected before the handler runs, and before the session is even
  // looked up, so a cross-origin POST costs us nothing.
  assertSameOrigin(request, env);

  const ctx: Ctx = {
    request,
    env,
    exec,
    url,
    params: matched.params,
    session: await resolveSession(env, request),
    clientId: clientIdFor(request),
  };

  const response = await matched.handler(ctx);

  // A WebSocket upgrade must be returned untouched: adding headers to a 101
  // invalidates it.
  if (response.status === 101) return response;

  return apiHeaders(response);
}

const apiHeaders = (response: Response): Response =>
  withSecurityHeaders(response, { profile: 'api', noindex: true });

/**
 * Serve a private page, authenticated.
 *
 * The asset is fetched from the static bundle only after the session checks
 * out. The shell itself contains no private data — it is filled in by an API
 * call — but serving it anonymously would still leak the structure of the
 * private areas, and would invite exactly the kind of "it 404s so it must not
 * exist" reasoning that gets things enumerated.
 */
async function handlePrivatePage(
  request: Request,
  env: Env,
  _exec: ExecutionContext,
  url: URL
): Promise<Response> {
  // Compare without a trailing slash: the asset layer and the gate must agree
  // on what "the sign-in page" is, or each redirects to the other forever.
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

  // The sign-in page must stay reachable while signed out, or there is no way
  // in. It is the one exception to the rule above.
  if (path === SIGN_IN_PATH) {
    return withSecurityHeaders(await env.ASSETS.fetch(request), { noindex: true });
  }

  const session = await resolveSession(env, request);

  if (!session) {
    const target = new URL(SIGN_IN_PATH, url.origin);
    target.searchParams.set('next', path);
    return withSecurityHeaders(
      new Response(null, { status: 302, headers: { location: target.toString() } }),
      { noindex: true }
    );
  }

  const area = path.startsWith('/hub') ? 'hub' : 'vault';
  if (!session.scopes.includes(area)) {
    return withSecurityHeaders(new Response('Forbidden', { status: 403 }), { noindex: true });
  }

  // Optional second gate in front of the homelab: a Cloudflare Access policy
  // in addition to the passkey. Belt and braces for the area that fronts
  // infrastructure rather than data.
  if (area === 'hub' && env.ACCESS_AUD && env.ACCESS_TEAM_DOMAIN) {
    if (!request.headers.get('cf-access-jwt-assertion')) {
      return withSecurityHeaders(
        new Response('Cloudflare Access required.', { status: 403 }),
        { noindex: true }
      );
    }
  }

  const asset = await env.ASSETS.fetch(request);

  let response = withSecurityHeaders(asset, { noindex: true });
  // Location is requested on the family routes and nowhere else; the default
  // Permissions-Policy blocks it everywhere.
  if (area === 'vault') response = allowGeolocation(response);

  const headers = new Headers(response.headers);
  // A private page must never enter a shared cache, and must not be restored
  // from the back/forward cache after sign-out.
  headers.set('cache-control', 'private, no-store, must-revalidate');
  headers.set('vary', 'cookie');

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function handleError(error: unknown, env: Env, url: URL): Response {
  const isApi = url.pathname.startsWith('/api/');

  if (error instanceof HttpError) {
    if (isApi) return apiHeaders(error.toResponse());
    // A page request gets a page-shaped answer, not a JSON API envelope.
    return withSecurityHeaders(
      new Response(error.message, { status: error.toResponse().status, headers: PAGE_ERROR_HEADERS }),
      { noindex: true }
    );
  }

  /*
   * Unexpected failure.
   *
   * The message is logged, never returned. An error body is attacker-visible
   * output, and a stack trace naming internal modules and bindings is a free
   * map of the system.
   */
  console.error('unhandled', {
    path: url.pathname,
    message: error instanceof Error ? error.message : String(error),
    stack: env.ENVIRONMENT === 'development' && error instanceof Error ? error.stack : undefined,
  });

  if (!isApi) {
    return withSecurityHeaders(
      new Response('Something went wrong. Try again in a moment.', { status: 500, headers: PAGE_ERROR_HEADERS }),
      { noindex: true }
    );
  }
  return apiHeaders(fail('internal', 'Something went wrong.'));
}

const PAGE_ERROR_HEADERS = {
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
} as const;

