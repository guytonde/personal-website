/**
 * Sign-in and registration forms.
 *
 * Both buttons start disabled and are enabled here only after confirming the
 * browser can actually do passkeys. An enabled button that throws a
 * `NotSupportedError` when pressed is worse than a disabled one that says why.
 */

import { PasskeyError, passkeysAvailable, platformAuthenticatorAvailable, register, signIn } from './passkey';

export function mountSignIn(): void {
  mountSignInForm();
  mountRegisterForm();
}

/** Only same-origin absolute paths, so `?next=` cannot become an open redirect. */
function safeNext(): string {
  const raw = new URLSearchParams(location.search).get('next') ?? '/family';
  return /^\/[A-Za-z0-9/_-]*$/.test(raw) ? raw : '/family';
}

function mountSignInForm(): void {
  const form = document.querySelector<HTMLFormElement>('[data-signin]');
  if (!form) return;

  const button = form.querySelector<HTMLButtonElement>('[data-signin-go]');
  const status = form.querySelector<HTMLElement>('[data-signin-status]');
  const handle = form.querySelector<HTMLInputElement>('#handle');
  if (!button || !status) return;

  void (async () => {
    if (!passkeysAvailable()) {
      status.textContent = window.isSecureContext
        ? 'this browser does not support passkeys'
        : 'passkeys require HTTPS';
      return;
    }
    button.disabled = false;
    status.textContent = (await platformAuthenticatorAvailable())
      ? 'ready — use this device or a security key'
      : 'ready — use a security key or another device';
  })();

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    button.disabled = true;
    status.textContent = 'waiting for your passkey…';

    void signIn(handle?.value.trim() || undefined)
      .then((account) => {
        status.textContent = `signed in as ${account.displayName}`;
        location.href = safeNext();
      })
      .catch((error: unknown) => {
        button.disabled = false;
        status.textContent =
          error instanceof PasskeyError ? error.message : 'Sign-in failed. Try again.';
      });
  });
}

function mountRegisterForm(): void {
  const form = document.querySelector<HTMLFormElement>('[data-register]');
  if (!form) return;

  const button = form.querySelector<HTMLButtonElement>('[data-register-go]');
  const status = form.querySelector<HTMLElement>('[data-register-status]');
  const handle = form.querySelector<HTMLInputElement>('#new-handle');
  const invite = form.querySelector<HTMLInputElement>('#invite');
  if (!button || !status || !handle) return;

  if (passkeysAvailable()) button.disabled = false;

  form.addEventListener('submit', (event) => {
    event.preventDefault();

    const value = handle.value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,30}$/.test(value)) {
      status.textContent = '2–31 characters: letters, digits, dot, dash, underscore';
      handle.focus();
      return;
    }

    button.disabled = true;
    status.textContent = 'creating a passkey…';

    void register({
      handle: value,
      displayName: value,
      invite: invite?.value.trim() || undefined,
      // A label makes the device list readable later; the platform name is a
      // reasonable guess and the user can rename it.
      label: navigator.platform || 'this device',
    })
      .then(() => {
        status.textContent = 'registered — signing you in';
        location.href = safeNext();
      })
      .catch((error: unknown) => {
        button.disabled = false;
        status.textContent =
          error instanceof PasskeyError ? error.message : 'Registration failed. Try again.';
      });
  });
}
