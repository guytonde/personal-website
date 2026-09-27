/**
 * Family location UI.
 *
 * Deliberately a list, not a map. A map means a tile provider, which means
 * every coordinate you pan over is disclosed to a third party by the tile
 * requests themselves — which would quietly undo the entire point of
 * encrypting the coordinates in the first place. A self-hosted tile server or
 * an offline vector style is the way to add one; see docs/ZERO-KNOWLEDGE.md.
 *
 * Until then: last known position per device, with age, accuracy and a link
 * out to a map of the user's choosing, opened only when they click it.
 */

import type { LocationFix } from '../../shared/vault-format';
import {
  TRACKING_PRESETS,
  VaultClientError,
  capture,
  enrolThisDevice,
  getFamily,
  listDevices,
  sync,
  uploadBatch,
  type DecryptedPoint,
  type TrackingMode,
} from './client';
import * as keystore from './keystore';

const STORAGE_KEY = 'vault:mode';

interface Ui {
  readonly root: HTMLElement;
  readonly status: HTMLElement | null;
  readonly body: HTMLElement;
  readonly controls: HTMLElement | null;
  readonly progress: HTMLElement | null;
  readonly shareButton: HTMLButtonElement | null;
  readonly syncButton: HTMLButtonElement | null;
  readonly modeSelect: HTMLSelectElement | null;
}

export function mountVault(): void {
  const root = document.querySelector<HTMLElement>('[data-vault]');
  if (!root) return;

  const body = root.querySelector<HTMLElement>('[data-vault-body]');
  if (!body) return;

  const ui: Ui = {
    root,
    body,
    status: document.querySelector<HTMLElement>('[data-vault-status]'),
    controls: root.querySelector<HTMLElement>('[data-vault-controls]'),
    progress: root.querySelector<HTMLElement>('[data-vault-progress]'),
    shareButton: root.querySelector<HTMLButtonElement>('[data-vault-share]'),
    syncButton: root.querySelector<HTMLButtonElement>('[data-vault-sync]'),
    modeSelect: root.querySelector<HTMLSelectElement>('[data-vault-mode]'),
  };

  void start(ui);
}

async function start(ui: Ui): Promise<void> {
  setStatus(ui, 'checking enrolment');

  try {
    const existing = await keystore.getDevice();

    if (!existing) {
      renderEnrolPrompt(ui);
      return;
    }

    // Erase epoch keys past their retention window on every start. This is
    // what makes the forward-secrecy claim real rather than aspirational: once
    // every member's device has forgotten an epoch key, the ciphertext still in
    // R2 is unreadable by anyone, including whoever wrote it.
    const pruned = await keystore.pruneExpiredEpochKeys();
    if (pruned > 0) console.info(`[vault] erased ${pruned} expired epoch key(s)`);

    if (ui.controls) ui.controls.hidden = false;
    wireControls(ui);
    await refresh(ui);
  } catch (error) {
    renderError(ui, error);
  }
}

function renderEnrolPrompt(ui: Ui): void {
  setStatus(ui, 'not enrolled');
  ui.body.replaceChildren();

  const note = el('p', 'note', 'This device has no vault keys yet.');
  const detail = el(
    'p',
    'note mbs-2',
    'Enrolling generates an X25519 and an Ed25519 key pair here, in this browser. ' +
      'Both are non-extractable — script on this origin can use them but cannot copy them out — ' +
      'so they cannot be backed up or moved. A replacement device enrols fresh; that is what the ' +
      'recovery key is for.'
  );

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn--primary mbs-2';
  button.textContent = 'Enrol this device';

  button.addEventListener('click', () => {
    button.disabled = true;
    setStatus(ui, 'generating keys');

    void enrolThisDevice(navigator.platform || 'browser')
      .then(async () => {
        if (ui.controls) ui.controls.hidden = false;
        wireControls(ui);
        await refresh(ui);
      })
      .catch((error: unknown) => {
        button.disabled = false;
        renderError(ui, error);
      });
  });

  ui.body.append(note, detail, button);
}

function wireControls(ui: Ui): void {
  const saved = readMode();
  if (ui.modeSelect) {
    ui.modeSelect.value = saved;
    ui.modeSelect.addEventListener('change', () => {
      const mode = ui.modeSelect!.value as TrackingMode;
      writeMode(mode);
      restartTracking(ui, mode);
    });
  }

  ui.shareButton?.addEventListener('click', () => void shareNow(ui));
  ui.syncButton?.addEventListener('click', () => void refresh(ui));

  restartTracking(ui, saved);
}

// ------------------------------------------------------------------ tracking

let trackingTimer: ReturnType<typeof setInterval> | null = null;
let lastFix: LocationFix | null = null;
const pending: LocationFix[] = [];
/** Held while a capture or upload is running, so ticks cannot overlap. */
let busy = false;

function restartTracking(ui: Ui, mode: TrackingMode): void {
  if (trackingTimer !== null) {
    clearInterval(trackingTimer);
    trackingTimer = null;
  }

  const policy = TRACKING_PRESETS[mode];
  if (policy.intervalSeconds <= 0) {
    setStatus(ui, mode === 'off' ? 'tracking off' : 'manual sharing');
    return;
  }

  setStatus(ui, `tracking every ${policy.intervalSeconds}s while this tab is open`);

  trackingTimer = setInterval(() => {
    // Skipped while hidden. On iOS the timer will not fire anyway; on desktop
    // this avoids collecting a position the user is not present for.
    if (document.hidden) return;
    void tick(ui, mode);
  }, policy.intervalSeconds * 1000);
}

async function tick(ui: Ui, mode: TrackingMode): Promise<void> {
  // A position fix can take up to 20 s, longer than the fastest interval. A
  // second tick starting meanwhile would race the first on `pending`.
  if (busy) return;
  busy = true;
  const policy = TRACKING_PRESETS[mode];
  try {
    const fix = await capture({ policy, previous: lastFix });
    if (!fix) return; // Did not move far enough to be worth an upload.

    lastFix = fix;
    enqueue(fix);

    if (pending.length >= policy.batchSize) {
      await flush(ui);
    }
  } catch (error) {
    setStatus(ui, describe(error));
  } finally {
    busy = false;
  }
}

/** At most this many fixes wait while offline; beyond it the oldest are dropped. */
const MAX_PENDING = 200;

async function flush(ui: Ui): Promise<void> {
  if (pending.length === 0) return;

  const device = await keystore.getDevice();
  if (!device) return;

  const { currentEpoch } = await getFamily();

  // Removed from the queue only once the upload has succeeded. Taking them
  // out first would mean a dropped connection or an expired session silently
  // discards the fixes; this way they go out with the next attempt.
  const batch = pending.slice();
  await uploadBatch(batch, currentEpoch);
  pending.splice(0, batch.length);
  setStatus(ui, `shared ${batch.length} fix${batch.length === 1 ? '' : 'es'}`);
}

function enqueue(fix: LocationFix): void {
  pending.push(fix);
  if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
}

async function shareNow(ui: Ui): Promise<void> {
  if (!ui.shareButton || busy) return;
  busy = true;
  ui.shareButton.disabled = true;
  setProgress(ui, true);
  setStatus(ui, 'getting a position fix');

  try {
    const fix = await capture({ policy: TRACKING_PRESETS.manual, previous: null });
    if (fix) {
      lastFix = fix;
      enqueue(fix);
      await flush(ui);
    }
    await refresh(ui);
  } catch (error) {
    setStatus(ui, describe(error));
  } finally {
    busy = false;
    ui.shareButton.disabled = false;
    setProgress(ui, false);
  }
}

// -------------------------------------------------------------------- render

let cursor = 0;
const latest = new Map<string, DecryptedPoint>();

async function refresh(ui: Ui): Promise<void> {
  setProgress(ui, true);
  setStatus(ui, 'syncing');

  try {
    const { points, cursor: next, rejected } = await sync(cursor);
    cursor = next;

    for (const point of points) {
      const existing = latest.get(point.deviceId);
      if (!existing || point.t > existing.t) latest.set(point.deviceId, point);
    }

    const { devices } = await listDevices();
    const labels = new Map(devices.map((d) => [d.deviceId as string, d.label]));

    renderPeople(ui, labels);
    setStatus(ui, `synced · ${latest.size} device${latest.size === 1 ? '' : 's'}`);
    if (rejected > 0) {
      // Integrity failures are surfaced, never absorbed: this is what a
      // server serving forged or altered location data would look like.
      const warning = el(
        'p',
        'note note--crit mbs-2',
        `${rejected} update${rejected === 1 ? '' : 's'} failed verification and ${rejected === 1 ? 'was' : 'were'} not shown. ` +
          'That should never happen in normal use; it can mean stored data was altered.'
      );
      warning.setAttribute('role', 'alert');
      ui.body.append(warning);
    }
  } catch (error) {
    if (error instanceof VaultClientError && error.code === 'unauthorized') {
      location.href = `/family/sign-in?next=${encodeURIComponent(location.pathname)}`;
      return;
    }
    renderError(ui, error);
  } finally {
    setProgress(ui, false);
  }
}

function renderPeople(ui: Ui, labels: Map<string, string>): void {
  ui.body.replaceChildren();

  if (latest.size === 0) {
    ui.body.append(
      el(
        'p',
        'note',
        'No positions yet. Press "Share location now", or ask another family member to.'
      )
    );
    return;
  }

  const list = el('ul', 'rows');
  const entries = [...latest.entries()].sort((a, b) => b[1].t - a[1].t);

  for (const [deviceId, fix] of entries) {
    const item = el('li');
    const row = el('div', 'row');

    row.append(el('span', 'row__title', labels.get(deviceId) ?? deviceId));
    row.append(el('span', 'row__meta', `${relative(Date.now() - fix.t)} ago · ±${fix.acc} m`));

    const detail = el('span', 'row__desc');
    detail.append(document.createTextNode(`${fix.lat.toFixed(4)}, ${fix.lon.toFixed(4)}`));

    if (fix.spd !== undefined && fix.spd > 0.5) {
      detail.append(document.createTextNode(` · ${Math.round(fix.spd * 3.6)} km/h`));
    }
    if (fix.bat !== undefined) {
      detail.append(
        document.createTextNode(` · ${Math.round(fix.bat * 100)}%${fix.chg ? ' charging' : ''}`)
      );
    }

    // A map link, opened only if the user clicks it. Nothing is requested from
    // a tile provider just by rendering this page.
    const link = document.createElement('a');
    link.href = `https://www.openstreetmap.org/?mlat=${fix.lat}&mlon=${fix.lon}#map=16/${fix.lat}/${fix.lon}`;
    link.rel = 'noopener noreferrer';
    link.target = '_blank';
    link.textContent = 'map';
    detail.append(document.createTextNode(' · '), link);

    row.append(detail);
    item.append(row);
    list.append(item);
  }

  ui.body.append(list);
}

function renderError(ui: Ui, error: unknown): void {
  ui.body.replaceChildren();
  const message = el('p', 'note note--warn', describe(error));
  message.setAttribute('role', 'alert');
  ui.body.append(message);
  setStatus(ui, 'error');
}

// ------------------------------------------------------------------- helpers

function describe(error: unknown): string {
  if (error instanceof VaultClientError) return error.message;
  // Checked structurally. `instanceof GeolocationPositionError` throws a
  // ReferenceError where that global does not exist, turning the error
  // handler into a second error. A `DOMException` also has a numeric `code`,
  // so the constant is checked too, not just the number.
  if (isGeolocationError(error)) {
    if (error.code === error.PERMISSION_DENIED) return 'Location permission denied. Allow it in your browser settings.';
    if (error.code === error.POSITION_UNAVAILABLE) return 'Position unavailable — no GPS or network fix right now.';
    if (error.code === error.TIMEOUT) return 'Timed out waiting for a position fix.';
  }
  return error instanceof Error && error.message ? error.message : 'Something went wrong.';
}

function isGeolocationError(error: unknown): error is GeolocationPositionError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    'PERMISSION_DENIED' in error &&
    typeof (error as { code: unknown }).code === 'number'
  );
}

function readMode(): TrackingMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && stored in TRACKING_PRESETS) return stored as TrackingMode;
  } catch {
    // Private mode, or storage blocked. The default is fine.
  }
  return 'manual';
}

function writeMode(mode: TrackingMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Not worth surfacing; the setting simply will not persist.
  }
}

function setStatus(ui: Ui, text: string): void {
  if (ui.status) ui.status.textContent = text;
}

function setProgress(ui: Ui, visible: boolean): void {
  if (ui.progress) ui.progress.hidden = !visible;
}

function el(tag: string, className = '', text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function relative(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}
