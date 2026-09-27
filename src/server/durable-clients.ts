/**
 * Typed accessors for the Durable Object namespaces.
 *
 * Two jobs: name the instances consistently (a typo in an ID string is a
 * silently-separate object, which is a horrible bug to find), and give the
 * call sites RPC types without importing the DO classes into the request path.
 */

import type { GateKeeper, SpendRequest, SpendResult } from '../../worker/durable/gatekeeper';
import type { FamilyRoom } from '../../worker/durable/family-room';
import type { HomelabHub } from '../../worker/durable/homelab-hub';

/**
 * The gate is sharded by client rather than being one global instance: a
 * single object would serialise every request on the site through one thread.
 */
export function gatekeeperFor(env: Env, clientId: string): DurableObjectStub<GateKeeper> {
  const id = env.GATEKEEPER.idFromName(`c:${clientId}`);
  return env.GATEKEEPER.get(id) as DurableObjectStub<GateKeeper>;
}

/**
 * One room per family. This is the serialisation point for epoch transitions —
 * two concurrent membership changes must not both allocate epoch N+1, or half
 * the family ends up holding a key the other half never receives.
 */
export function familyRoomFor(env: Env, familyId: string): DurableObjectStub<FamilyRoom> {
  const id = env.FAMILY_ROOM.idFromName(`f:${familyId}`);
  return env.FAMILY_ROOM.get(id) as DurableObjectStub<FamilyRoom>;
}

/** One per agent. Holds that agent's outbound socket and last snapshot. */
export function homelabHubFor(env: Env, agentId: string): DurableObjectStub<HomelabHub> {
  const id = env.HOMELAB_HUB.idFromName(`a:${agentId}`);
  return env.HOMELAB_HUB.get(id) as DurableObjectStub<HomelabHub>;
}

export type { SpendRequest, SpendResult };
