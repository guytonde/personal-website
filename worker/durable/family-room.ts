import { DurableObject } from 'cloudflare:workers';
import { safeClose, safeSend } from './socket';

/**
 * Coordination for one family.
 *
 * Why this has to be a Durable Object
 * -----------------------------------
 * Epoch rotation is a read-modify-write across several systems: allocate
 * epoch N+1, wrap the new key to every current device, upload the envelopes,
 * then commit. If two rotations run concurrently — say a parent removes a
 * member on their phone while the other parent adds one on a laptop — both
 * read `current_epoch = 4`, both allocate 5, and each wraps a *different*
 * random key. Whichever commits second wins, and every device that already
 * fetched the loser's envelope is now holding a key that decrypts nothing.
 *
 * Nothing about that is fixable with retries: the damage is silent, and the
 * symptom is "some location history stopped loading last Tuesday". A Durable
 * Object is single-threaded per family, so `beginRotation` is atomic and the
 * second caller gets a conflict instead of a corrupt epoch.
 *
 * It also holds the WebSocket fan-out, so a device learns about new blobs
 * without polling. Hibernation means an idle family costs nothing.
 */

export interface RotationTicket {
  readonly epoch: number;
  readonly expiresAt: number;
  /** Devices that must receive an envelope before the rotation can commit. */
  readonly deviceIds: readonly string[];
}

export type BeginRotationResult =
  | { readonly ok: true; readonly ticket: RotationTicket }
  | { readonly ok: false; readonly reason: 'in_progress'; readonly expiresAt: number };

export type CommitRotationResult =
  | { readonly ok: true; readonly epoch: number }
  | { readonly ok: false; readonly reason: 'no_rotation' | 'stale' | 'incomplete'; readonly missing?: string[] };

interface RotationState {
  readonly epoch: number;
  readonly startedAt: number;
  readonly expiresAt: number;
  readonly deviceIds: string[];
}

/** A rotation abandoned halfway must not block the family forever. */
const ROTATION_TTL_MS = 5 * 60 * 1000;

interface Attachment {
  readonly accountId: string;
  readonly deviceId: string;
}

export class FamilyRoom extends DurableObject<Env> {
  // -------------------------------------------------------------- epochs

  async currentEpoch(): Promise<number> {
    return (await this.ctx.storage.get<number>('epoch')) ?? 0;
  }

  /** Seed the object from D1 the first time a family touches it. */
  async initialise(epoch: number): Promise<void> {
    if ((await this.ctx.storage.get<number>('epoch')) === undefined) {
      await this.ctx.storage.put('epoch', epoch);
    }
  }

  /**
   * Claim the right to mint the next epoch.
   *
   * The device list is captured here, at the moment the rotation begins, and
   * checked again at commit. A device enrolled during the rotation is not in
   * the list and will not have an envelope — it re-enrols against the new
   * epoch afterwards rather than being silently locked out.
   */
  async beginRotation(deviceIds: readonly string[]): Promise<BeginRotationResult> {
    const now = Date.now();
    const active = await this.ctx.storage.get<RotationState>('rotation');

    if (active && active.expiresAt > now) {
      return { ok: false, reason: 'in_progress', expiresAt: active.expiresAt };
    }

    const epoch = (await this.currentEpoch()) + 1;
    const state: RotationState = {
      epoch,
      startedAt: now,
      expiresAt: now + ROTATION_TTL_MS,
      deviceIds: [...deviceIds],
    };

    await this.ctx.storage.put('rotation', state);
    return { ok: true, ticket: { epoch, expiresAt: state.expiresAt, deviceIds: state.deviceIds } };
  }

  /**
   * Commit, once every device in the captured list has an envelope.
   *
   * The completeness check is the safety property: committing with a device
   * missing would advance `current_epoch` past a key that device can never
   * obtain, and its owner would simply stop seeing anyone's location.
   */
  async commitRotation(epoch: number, coveredDeviceIds: readonly string[]): Promise<CommitRotationResult> {
    const state = await this.ctx.storage.get<RotationState>('rotation');
    if (!state) {
      // Already committed: the caller is retrying after a failure *after* this
      // object committed (e.g. the D1 update in the route). Reporting success
      // lets that retry finish the job. Refusing would leave the room and D1
      // permanently disagreeing about the current epoch.
      if ((await this.currentEpoch()) === epoch) return { ok: true, epoch };
      return { ok: false, reason: 'no_rotation' };
    }
    if (state.epoch !== epoch) return { ok: false, reason: 'stale' };

    const covered = new Set(coveredDeviceIds);
    const missing = state.deviceIds.filter((id) => !covered.has(id));
    if (missing.length > 0) return { ok: false, reason: 'incomplete', missing };

    await this.ctx.storage.put('epoch', epoch);
    await this.ctx.storage.delete('rotation');

    this.#broadcast({ type: 'epoch', epoch });
    return { ok: true, epoch };
  }

  async abortRotation(epoch: number): Promise<void> {
    const state = await this.ctx.storage.get<RotationState>('rotation');
    if (state && state.epoch === epoch) await this.ctx.storage.delete('rotation');
  }

  // ------------------------------------------------------------ fan-out

  /**
   * Tell connected devices that a new object exists.
   *
   * The notification carries an object key and nothing else — no coordinates,
   * no device labels. A device fetches and decrypts on its own.
   */
  async announceObject(objectKey: string, epoch: number): Promise<void> {
    this.#broadcast({ type: 'object', key: objectKey, epoch });
    await this.ctx.storage.put('lastActivity', Date.now());
  }

  /** Live connections, for the "who is online" indicator. */
  async presence(): Promise<Array<{ accountId: string; deviceId: string }>> {
    return this.ctx.getWebSockets().map((ws) => {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      return { accountId: attachment?.accountId ?? '', deviceId: attachment?.deviceId ?? '' };
    });
  }

  /**
   * Accept a device's socket.
   *
   * `acceptWebSocket` rather than `accept` opts into hibernation: the object
   * can be evicted from memory while sockets stay open, and is revived on the
   * next message. A family of five idle phones costs nothing to keep connected.
   */
  async openDeviceSocket(accountId: string, deviceId: string): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ accountId, deviceId } satisfies Attachment);

    safeSend(server, JSON.stringify({ type: 'hello', epoch: await this.currentEpoch() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // The socket is a notification channel, not an API. The only thing a
    // client may send is a keepalive; anything else is ignored rather than
    // parsed, so there is no message-handling surface here to attack.
    if (typeof message === 'string' && message === 'ping') safeSend(ws, 'pong');
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    safeClose(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    safeClose(ws, 1011, 'socket error');
  }

  #broadcast(message: unknown): void {
    const text = JSON.stringify(message);
    // A dead socket is not worth failing a rotation over.
    for (const ws of this.ctx.getWebSockets()) safeSend(ws, text);
  }
}
