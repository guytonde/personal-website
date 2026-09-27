/**
 * Snapshot validation, shared by the ingest route and the Durable Object.
 *
 * A valid signature proves who sent a snapshot, not that it is well formed. A
 * buggy or outdated agent can sign `{ "host": null }` perfectly well, and
 * without this the failure would land somewhere unhelpful: a TypeError inside
 * the Durable Object, or a dashboard that throws on every render.
 *
 * Shallow and forgiving on purpose. Required numbers must be numbers; lists
 * default to empty; malformed list entries are dropped rather than rejecting
 * the whole report, because one odd container should not blank the dashboard.
 */

import type {
  ContainerInfo,
  FilesystemUsage,
  HomelabSnapshot,
  ServiceCheck,
  ServiceState,
} from './types';

/**
 * Upper bound on a serialised snapshot. Well above a real one (a few KB) and
 * below the Durable Object storage limit for a single value, so a snapshot that
 * passes here can always be stored.
 */
export const MAX_SNAPSHOT_CHARS = 128 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const optNum = (v: unknown): number | undefined => (isNum(v) ? v : undefined);
const STATES: readonly ServiceState[] = ['up', 'degraded', 'down', 'unknown'];
const state = (v: unknown): ServiceState => (STATES.includes(v as ServiceState) ? (v as ServiceState) : 'unknown');

function list<T>(value: unknown, each: (item: Record<string, unknown>) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value.slice(0, 256)) {
    if (!isObject(item)) continue;
    const parsed = each(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

/** A well-formed snapshot, or null if the required core is missing. */
export function normaliseSnapshot(value: unknown, agentId: string): HomelabSnapshot | null {
  if (!isObject(value) || !isNum(value.capturedAt) || !isObject(value.host)) return null;

  const host = value.host;
  if (!isNum(host.cpuPct) || !isNum(host.memUsedBytes) || !isNum(host.memTotalBytes)) return null;

  const network = isObject(value.network) ? value.network : {};
  const facts: Record<string, string> = {};
  if (isObject(value.facts)) {
    for (const [k, v] of Object.entries(value.facts).slice(0, 32)) {
      if (isStr(v)) facts[k.slice(0, 64)] = v.slice(0, 256);
    }
  }

  const loadAvg = Array.isArray(host.loadAvg) ? host.loadAvg.filter(isNum).slice(0, 3) : undefined;

  return {
    agentId,
    capturedAt: value.capturedAt,
    host: {
      cpuPct: host.cpuPct,
      memUsedBytes: host.memUsedBytes,
      memTotalBytes: host.memTotalBytes,
      uptimeSec: isNum(host.uptimeSec) ? host.uptimeSec : 0,
      ...(optNum(host.swapUsedBytes) !== undefined && { swapUsedBytes: host.swapUsedBytes as number }),
      ...(loadAvg && loadAvg.length > 0 && { loadAvg }),
      ...(optNum(host.tempC) !== undefined && { tempC: host.tempC as number }),
    },
    filesystems: list<FilesystemUsage>(value.filesystems, (f) =>
      isStr(f.mount) && isNum(f.usedBytes) && isNum(f.totalBytes)
        ? { mount: f.mount, usedBytes: f.usedBytes, totalBytes: f.totalBytes }
        : null
    ),
    containers: list<ContainerInfo>(value.containers, (c) =>
      isStr(c.name)
        ? { name: c.name, image: isStr(c.image) ? c.image : '', state: state(c.state), status: isStr(c.status) ? c.status : '' }
        : null
    ),
    services: list<ServiceCheck>(value.services, (s) =>
      isStr(s.name)
        ? {
            name: s.name,
            state: state(s.state),
            ...(optNum(s.latencyMs) !== undefined && { latencyMs: s.latencyMs as number }),
            ...(isStr(s.detail) && { detail: s.detail.slice(0, 200) }),
          }
        : null
    ),
    network: { hostname: isStr(network.hostname) ? network.hostname : '' },
    ...(Object.keys(facts).length > 0 && { facts }),
  };
}
