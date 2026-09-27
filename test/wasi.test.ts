import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wasi, OutputLimitExceeded } from '../src/client/demos/wasi.ts';

/**
 * Runs the real artifact through the real shim.
 *
 * This is the test that matters for the C demo: it proves the syscall shim in
 * src/client/demos/wasi.ts can host a WASI command module end to end, argv
 * through to stdout. Node is not the browser, but `WebAssembly` and
 * `TextDecoder` are the same objects, and the shim touches nothing else.
 */

const ARTIFACT = new URL('../public/wasm/sieve.wasm', import.meta.url);

async function runSieve(args: string[], maxOutputBytes = 64 * 1024) {
  let stdout = '';
  let stderr = '';

  const wasi = new Wasi({
    args: ['demo', ...args],
    maxOutputBytes,
    onOutput: (stream, text) => {
      if (stream === 'stdout') stdout += text;
      else stderr += text;
    },
  });

  const bytes = readFileSync(ARTIFACT);
  const { instance } = await WebAssembly.instantiate(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    wasi.imports
  );

  const exitCode = await wasi.start(instance);
  return { stdout, stderr, exitCode };
}

test('the artifact is a valid WebAssembly module', () => {
  assert.ok(WebAssembly.validate(readFileSync(ARTIFACT)), 'sieve.wasm failed validation');
});

test('counts primes below 100', async () => {
  const { stdout, exitCode } = await runSieve(['100']);
  assert.equal(exitCode, 0);
  assert.match(stdout, /counting primes below 100/);
  // pi(100) = 25 is the classic check value.
  assert.match(stdout, /pi\(100\) = 25/);
});

test('counts primes below 1000 and 10000', async () => {
  const a = await runSieve(['1000']);
  assert.match(a.stdout, /pi\(1000\) = 168/);

  const b = await runSieve(['10000']);
  assert.match(b.stdout, /pi\(10000\) = 1229/);
});

test('handles the demo default of two million', async () => {
  const { stdout, exitCode } = await runSieve(['2000000']);
  assert.equal(exitCode, 0);
  assert.match(stdout, /pi\(2000000\) = 148933/);
});

test('handles the edge cases around the start of the sieve', async () => {
  assert.match((await runSieve(['0'])).stdout, /pi\(0\) = 0/);
  assert.match((await runSieve(['1'])).stdout, /pi\(1\) = 0/);
  assert.match((await runSieve(['2'])).stdout, /pi\(2\) = 1/);
  assert.match((await runSieve(['3'])).stdout, /pi\(3\) = 2/);
});

test('falls back to a default when no argument is given', async () => {
  const { stdout } = await runSieve([]);
  assert.match(stdout, /pi\(1000000\) = 78498/);
});

test('clamps an absurd argument instead of trapping', async () => {
  // Without the clamp this would write past the end of linear memory.
  const { stdout, exitCode } = await runSieve(['999999999']);
  assert.equal(exitCode, 0);
  assert.match(stdout, /pi\(5000000\) = 348513/);
});

test('ignores a non-numeric argument rather than crashing', async () => {
  const { exitCode, stdout } = await runSieve(['not-a-number']);
  assert.equal(exitCode, 0);
  assert.match(stdout, /pi\(0\) = 0/);
});

test('enforces the output limit', async () => {
  // A tiny budget cannot even hold the first line.
  await assert.rejects(() => runSieve(['100'], 4), (error: unknown) => error instanceof OutputLimitExceeded);
});

test('exposes stdin through fd_read', async () => {
  // The sieve does not read stdin, so exercise the shim directly.
  const wasi = new Wasi({
    args: ['demo'],
    stdin: 'hello',
    maxOutputBytes: 1024,
    onOutput: () => {},
  });

  const memory = new WebAssembly.Memory({ initial: 1 });
  wasi.bind(memory);

  const imports = wasi.imports.wasi_snapshot_preview1 as Record<string, (...a: number[]) => number>;
  const view = new DataView(memory.buffer);

  // One iovec at 64 pointing at a 16-byte buffer at 128.
  view.setUint32(64, 128, true);
  view.setUint32(68, 16, true);

  const errno = imports.fd_read!(0, 64, 1, 96);
  assert.equal(errno, 0);
  assert.equal(view.getUint32(96, true), 5);

  const read = new TextDecoder().decode(new Uint8Array(memory.buffer, 128, 5));
  assert.equal(read, 'hello');
});

test('reports ENOSYS for unimplemented calls rather than trapping', () => {
  const wasi = new Wasi({ args: [], maxOutputBytes: 1024, onOutput: () => {} });
  wasi.bind(new WebAssembly.Memory({ initial: 1 }));
  const imports = wasi.imports.wasi_snapshot_preview1 as Record<string, (...a: number[]) => number>;

  assert.equal(imports.path_open!(0, 0, 0, 0, 0, 0, 0, 0, 0), 44); // ENOENT
  assert.equal(imports.sock_recv!(0, 0, 0, 0, 0, 0), 52); // ENOSYS
  assert.equal(imports.fd_write!(7, 0, 0, 0), 8); // EBADF for a non-stdio fd
});
