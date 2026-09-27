import { DurableObject } from 'cloudflare:workers';
import type { HomelabSnapshot } from '../../src/shared/types';
import { MAX_SNAPSHOT_CHARS, normaliseSnapshot } from '../../src/shared/homelab';
import { safeClose, safeSend } from './socket';

/**
 * One homelab agent's connection and latest state.
 *
 * The architecture this exists to support
 * ---------------------------------------
 * Cloudflare cannot reach a machine on your LAN. Nothing can, unless you open
 * a hole — and "forward port 3000 to the NAS" is how homelabs end up in
 * Shodan. So the direction of the connection is inverted:
 *
 *   agent (inside the LAN)  --outbound WSS-->  this object  <--  dashboard
 *
 * The agent dials out. There is no listening socket on the home network, no
 * port forward, no inbound firewall rule, and nothing for a scanner to find.
 * If the agent stops, the dashboard goes stale and says so, which is a far
 * better failure mode than an exposed service.
 *
 * A Durable Object is the right home for this because a WebSocket has to
 * terminate *somewhere specific*. A stateless Worker instance is per-request
 * and per-colo; it cannot hold a connection that the dashboard, arriving at a
 * different colo minutes later, can then read from.
 */

export interface AgentState {
  readonly online: boolean;
  readonly lastSeenAt: number | null;
  readonly snapshot: HomelabSnapshot | null;
  /** Round-trip time of the last keepalive, if measured. */
  readonly rttMs: number | null;
}

/** An agent that has not reported within this is shown as stale. */
export const STALENESS_MS = 90_000;

/** Snapshots retained for the sparkline. Small and bounded on purpose. */
const HISTORY_LENGTH = 60;

interface HistoryPoint {
  readonly at: number;
  readonly cpuPct: number;
  readonly memPct: number;
}

export class HomelabHub extends DurableObject<Env> {
  async state(): Promise<AgentState> {
    const [snapshot, lastSeenAt, rttMs] = await Promise.all([
      this.ctx.storage.get<HomelabSnapshot>('snapshot'),
      this.ctx.storage.get<number>('lastSeenAt'),
      this.ctx.storage.get<number>('rttMs'),
    ]);

    const connected = this.ctx.getWebSockets().length > 0;
    const fresh = lastSeenAt !== undefined && Date.now() - lastSeenAt < STALENESS_MS;

    return {
      // "Online" means recently heard from, not merely "socket object exists".
      // A half-open TCP connection can survive for minutes after a machine has
      // gone; freshness is the honest signal.
      online: connected && fresh,
      lastSeenAt: lastSeenAt ?? null,
      snapshot: snapshot ?? null,
      rttMs: rttMs ?? null,
    };
  }

  async history(): Promise<HistoryPoint[]> {
    return (await this.ctx.storage.get<HistoryPoint[]>('history')) ?? [];
  }

  /**
   * Record a snapshot.
   *
   * The signature is verified in the request path before this is called — the
   * Durable Object trusts its caller, which is the Worker, which does not
   * trust the agent.
   */
  async ingest(snapshot: HomelabSnapshot): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.put('snapshot', snapshot);
    await this.ctx.storage.put('lastSeenAt', now);

    const memPct =
      snapshot.host.memTotalBytes > 0
        ? (snapshot.host.memUsedBytes / snapshot.host.memTotalBytes) * 100
        : 0;

    const history = await this.history();
    history.push({ at: now, cpuPct: Math.round(snapshot.host.cpuPct), memPct: Math.round(memPct) });
    // Bounded, so an agent reporting every second cannot grow this without end.
    await this.ctx.storage.put('history', history.slice(-HISTORY_LENGTH));
  }

  /** Accept an authenticated agent's outbound socket. */
  async openAgentSocket(agentId: string): Promise<Response> {
    // One socket per agent. A reconnect after a network blip would otherwise
    // leave the old one broadcasting into a closed pipe.
    for (const existing of this.ctx.getWebSockets()) safeClose(existing, 1012, 'replaced by a new connection');

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ agentId } satisfies { agentId: string });
    await this.ctx.storage.put('lastSeenAt', Date.now());

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;

    // Cheap ceiling before parsing. An agent snapshot is a few KB; anything
    // larger is either a bug or an attempt to make this object expensive.
    if (message.length > MAX_SNAPSHOT_CHARS) {
      safeClose(ws, 1009, 'snapshot too large');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== 'object') return;

    const envelope = parsed as { type?: unknown; snapshot?: unknown; sentAt?: unknown };

    try {
      if (envelope.type === 'pong' && typeof envelope.sentAt === 'number' && Number.isFinite(envelope.sentAt)) {
        await this.ctx.storage.put('rttMs', Math.max(0, Date.now() - envelope.sentAt));
        await this.ctx.storage.put('lastSeenAt', Date.now());
        return;
      }

      if (envelope.type === 'snapshot') {
        const attachment = ws.deserializeAttachment() as { agentId?: string } | null;
        const snapshot = normaliseSnapshot(envelope.snapshot, attachment?.agentId ?? '');
        // Malformed reports are dropped, not fatal: the socket stays up and the
        // next good snapshot lands normally.
        if (snapshot) await this.ingest(snapshot);
      }
    } catch (error) {
      // A storage failure must not escape the handler; the agent retries on
      // its next interval anyway.
      console.warn('homelab socket message failed', { message: error instanceof Error ? error.message : String(error) });
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    safeClose(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    safeClose(ws, 1011, 'socket error');
  }

  /** Ask the agent for something over the existing outbound socket. */
  async request(payload: unknown): Promise<boolean> {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return false;
    return safeSend(sockets[0]!, JSON.stringify(payload));
  }
}
