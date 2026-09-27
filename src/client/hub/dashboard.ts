/**
 * Homelab dashboard.
 *
 * Renders whatever the agents last reported. The design rule throughout: never
 * show a number without showing how old it is. A monitoring dashboard that
 * confidently displays five-minute-old metrics as current is worse than no
 * dashboard, because you stop checking.
 *
 * Polling rather than a WebSocket. The data changes every fifteen seconds, a
 * poll is one cached request, and a socket for this would be a persistent
 * Durable Object connection per open tab in exchange for nothing.
 */

import type { ApiResponse, ContainerInfo, HomelabSnapshot, HomelabView, ServiceState } from '../../shared/types';

const POLL_INTERVAL_MS = 15_000;
/** Matches STALENESS_MS in worker/durable/homelab-hub.ts. */
const STALE_AFTER_MS = 90_000;

export function mountDashboard(): void {
  const hostEl = document.querySelector<HTMLElement>('[data-hub]');
  if (!hostEl) return;

  const status = hostEl.querySelector<HTMLElement>('[data-hub-status]');
  const bodyEl = hostEl.querySelector<HTMLElement>('[data-hub-body]');
  if (!bodyEl) return;

  // Re-bound so the polling closure keeps the non-null narrowing.
  const host = hostEl;
  const body = bodyEl;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  /**
   * Incremented whenever polling restarts. A refresh still in flight from an
   * older generation finishes but does not schedule a successor — otherwise
   * hiding and re-showing the tab mid-request would leave two polling loops
   * running, then three, and so on.
   */
  let generation = 0;

  async function refresh(): Promise<void> {
    const mine = generation;
    try {
      const response = await fetch('/api/hub/view', {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        // A hung request would otherwise stall polling for good: the finally
        // below never runs, so the next refresh is never scheduled.
        ...(typeof AbortSignal.timeout === 'function' && { signal: AbortSignal.timeout(15_000) }),
      });

      if (response.status === 401 || response.status === 403) {
        // The session expired while the tab sat open. Send them to sign in
        // rather than leaving a dashboard that silently stops updating.
        location.href = `/family/sign-in?next=${encodeURIComponent(location.pathname)}`;
        return;
      }

      const payload = (await response.json().catch(() => null)) as ApiResponse<HomelabView> | null;
      if (!payload) throw new Error(`unexpected response (HTTP ${response.status})`);
      if (!payload.ok) throw new Error(payload.message);

      render(body, payload.data);
      if (status) status.textContent = `updated ${formatTime(Date.now())}`;
      host.dataset.hubState = 'ok';
    } catch (error) {
      host.dataset.hubState = 'error';
      if (status) {
        status.textContent = `could not reach the API — retrying (${
          error instanceof Error ? error.message : 'unknown error'
        })`;
      }
    } finally {
      if (!stopped && mine === generation) timer = setTimeout(() => void refresh(), POLL_INTERVAL_MS);
    }
  }

  // Stop polling while the tab is hidden. A dashboard left open on a second
  // monitor overnight should not cost 5,760 requests.
  document.addEventListener('visibilitychange', () => {
    generation++;
    if (timer) clearTimeout(timer);
    timer = null;
    stopped = document.hidden;
    if (!stopped) void refresh();
  });

  void refresh();
}

// -------------------------------------------------------------------- render

function render(root: HTMLElement, view: HomelabView): void {
  root.replaceChildren();

  if (view.agents.length === 0) {
    root.append(
      note(
        'No agents are enrolled yet. Run the agent on a machine inside your network — ' +
          'see agent/README.md. It dials out; you do not open any ports.'
      )
    );
    return;
  }

  for (const agent of view.agents) {
    const stale = agent.lastSeenAt !== null && view.serverTime - agent.lastSeenAt > STALE_AFTER_MS;
    root.append(renderAgent(agent, stale, view.serverTime));
  }
}

function renderAgent(
  agent: HomelabView['agents'][number],
  stale: boolean,
  serverTime: number
): HTMLElement {
  const section = el('section', 'mbs-3');

  const header = el('div', 'between');
  const title = el('h2', 'h-inline');
  title.append(dot(agent.online && !stale ? 'up' : stale ? 'degraded' : 'down'), text(` ${agent.label}`));
  header.append(title);

  const age = el(
    'span',
    'meta',
    agent.lastSeenAt === null
      ? 'never reported'
      : stale
        ? `last seen ${relative(serverTime - agent.lastSeenAt)} ago — stale`
        : `updated ${relative(serverTime - agent.lastSeenAt)} ago`
  );
  header.append(age);
  section.append(header);

  if (!agent.snapshot) {
    section.append(note('This agent has not sent a snapshot yet.'));
    return section;
  }

  const snapshot = agent.snapshot;
  section.append(renderHost(snapshot, stale));

  if (snapshot.filesystems.length > 0) section.append(renderFilesystems(snapshot));
  if (snapshot.services.length > 0) section.append(renderServices(snapshot));
  if (snapshot.containers.length > 0) section.append(renderContainers(snapshot));
  if (snapshot.facts && Object.keys(snapshot.facts).length > 0) section.append(renderFacts(snapshot));

  return section;
}

function renderHost(snapshot: HomelabSnapshot, stale: boolean): HTMLElement {
  const grid = el('div', 'grid-auto mbs-2');
  if (stale) grid.style.opacity = '0.55';

  const memPct =
    snapshot.host.memTotalBytes > 0
      ? (snapshot.host.memUsedBytes / snapshot.host.memTotalBytes) * 100
      : 0;

  grid.append(stat('cpu', `${snapshot.host.cpuPct.toFixed(0)}%`, snapshot.host.cpuPct));
  grid.append(
    stat(
      'memory',
      `${bytes(snapshot.host.memUsedBytes)} / ${bytes(snapshot.host.memTotalBytes)}`,
      memPct
    )
  );
  grid.append(stat('uptime', uptime(snapshot.host.uptimeSec)));

  if (snapshot.host.loadAvg && snapshot.host.loadAvg.length >= 3) {
    grid.append(stat('load', snapshot.host.loadAvg.map((n) => n.toFixed(2)).join('  ')));
  }
  if (snapshot.host.tempC !== undefined) {
    grid.append(stat('temp', `${snapshot.host.tempC.toFixed(0)}°C`, (snapshot.host.tempC / 90) * 100));
  }
  if (snapshot.network.hostname) {
    grid.append(stat('host', snapshot.network.hostname));
  }

  return grid;
}

function renderFilesystems(snapshot: HomelabSnapshot): HTMLElement {
  const wrap = el('div', 'mbs-3');
  wrap.append(el('h3', 'label', 'Storage'));

  const list = el('ul', 'rows');
  for (const fs of snapshot.filesystems) {
    const pct = fs.totalBytes > 0 ? (fs.usedBytes / fs.totalBytes) * 100 : 0;
    const item = el('li');
    const row = el('div', 'row');
    row.append(el('span', 'row__title', fs.mount));
    row.append(el('span', 'row__meta', `${bytes(fs.usedBytes)} / ${bytes(fs.totalBytes)} · ${pct.toFixed(0)}%`));

    const meterWrap = el('span', 'row__desc');
    meterWrap.append(meter(pct));
    row.append(meterWrap);

    item.append(row);
    list.append(item);
  }
  wrap.append(list);
  return wrap;
}

function renderServices(snapshot: HomelabSnapshot): HTMLElement {
  const wrap = el('div', 'mbs-3');
  wrap.append(el('h3', 'label', 'Services'));

  const list = el('ul', 'rows');
  for (const service of snapshot.services) {
    const item = el('li');
    const row = el('div', 'row');

    const title = el('span', 'row__title');
    title.append(dot(service.state), text(` ${service.name}`));
    row.append(title);

    row.append(
      el(
        'span',
        'row__meta',
        service.latencyMs !== undefined ? `${service.latencyMs} ms` : service.state
      )
    );
    if (service.detail) row.append(el('span', 'row__desc', service.detail));

    item.append(row);
    list.append(item);
  }
  wrap.append(list);
  return wrap;
}

function renderContainers(snapshot: HomelabSnapshot): HTMLElement {
  const wrap = el('div', 'mbs-3');
  wrap.append(el('h3', 'label', `Containers (${snapshot.containers.length})`));

  const list = el('ul', 'rows');
  const sorted = [...snapshot.containers].sort(
    (a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name)
  );

  for (const container of sorted) {
    list.append(renderContainer(container));
  }
  wrap.append(list);
  return wrap;
}

function renderContainer(container: ContainerInfo): HTMLElement {
  const item = el('li');
  const row = el('div', 'row');

  const title = el('span', 'row__title');
  title.append(dot(container.state), text(` ${container.name}`));
  row.append(title);

  const parts: string[] = [container.status];
  if (container.cpuPct !== undefined) parts.push(`${container.cpuPct.toFixed(0)}% cpu`);
  if (container.memBytes !== undefined) parts.push(bytes(container.memBytes));
  if (container.restarts) parts.push(`${container.restarts} restarts`);
  row.append(el('span', 'row__meta', parts.join(' · ')));
  row.append(el('span', 'row__desc', container.image));

  item.append(row);
  return item;
}

function renderFacts(snapshot: HomelabSnapshot): HTMLElement {
  const wrap = el('div', 'mbs-3');
  wrap.append(el('h3', 'label', 'Details'));
  const list = el('dl', 'kv kv--start');
  for (const [key, value] of Object.entries(snapshot.facts ?? {})) {
    list.append(el('dt', '', key));
    list.append(el('dd', '', value));
  }
  wrap.append(list);
  return wrap;
}

// -------------------------------------------------------------------- pieces

function stat(label: string, value: string, percent?: number): HTMLElement {
  const cell = el('div');
  cell.append(el('div', 'meta', label));
  cell.append(el('div', 'nums', value));
  if (percent !== undefined) {
    const bar = meter(percent);
    bar.classList.add('mbs-2');
    cell.append(bar);
  }
  return cell;
}

function meter(percent: number): HTMLElement {
  const bar = el('div', 'meter');
  const clamped = Math.max(0, Math.min(100, percent));
  bar.style.setProperty('--value', String(clamped));
  if (clamped >= 90) bar.dataset.state = 'crit';
  else if (clamped >= 75) bar.dataset.state = 'warn';
  bar.setAttribute('role', 'meter');
  bar.setAttribute('aria-valuenow', clamped.toFixed(0));
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  return bar;
}

function dot(state: ServiceState): HTMLElement {
  const node = el('span', 'dot');
  node.dataset.state = state;
  // The colour is not the only signal; a screen reader gets the word.
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', state);
  return node;
}

function note(message: string): HTMLElement {
  return el('p', 'note mbs-2', message);
}

function el(tag: string, className = '', textContent?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textContent !== undefined) node.textContent = textContent;
  return node;
}

const text = (value: string): Text => document.createTextNode(value);

const rank = (state: ServiceState): number =>
  ({ down: 0, degraded: 1, unknown: 2, up: 3 })[state] ?? 4;

// ------------------------------------------------------------------ format

function bytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let n = value;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${n < 10 && unit > 0 ? n.toFixed(1) : Math.round(n)} ${units[unit]}`;
}

function uptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function relative(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

function formatTime(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds()
  ).padStart(2, '0')}`;
}
