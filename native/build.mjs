#!/usr/bin/env node
/**
 * Build the WebAssembly artifacts.
 *
 * Two paths:
 *
 *   1. wasi-sdk is installed  -> clang compiles native/sieve.c. This is the
 *                                real toolchain and what you should use.
 *   2. it is not              -> a functionally equivalent module is emitted
 *                                directly by native/wasm-encode.mjs, so a
 *                                fresh clone can run the demo immediately
 *                                without a 100 MB download.
 *
 * Either way the output is `public/wasm/sieve.wasm` exporting `_start`, and
 * the WASI shim in src/client/demos/wasi.ts cannot tell the difference — which
 * is the useful property, because it means path 2 genuinely exercises the same
 * code path the real artifact does.
 *
 * Usage: npm run wasm
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ModuleBuilder, I32, op, utf8 } from './wasm-encode.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = join(root, 'public', 'wasm');
const manifestPath = join(root, 'src', 'generated', 'artifacts.json');

// ------------------------------------------------------------------ clang

function findClang() {
  const sdk = process.env.WASI_SDK_PATH;
  const candidates = [];

  if (sdk) {
    candidates.push(join(sdk, 'bin', 'clang'), join(sdk, 'bin', 'clang.exe'));
  }
  candidates.push('clang', 'clang.exe');

  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'pipe' });
      return { path: candidate, sysroot: sdk ? join(sdk, 'share', 'wasi-sysroot') : null };
    } catch {
      // Try the next one.
    }
  }
  return null;
}

function compileWithClang(clang) {
  const output = join(outDir, 'sieve.wasm');
  const args = [
    '--target=wasm32-wasi',
    ...(clang.sysroot ? [`--sysroot=${clang.sysroot}`] : []),
    '-O2',
    // Smaller output: no debug info, dead code stripped, one section per symbol.
    '-flto',
    '-ffunction-sections',
    '-fdata-sections',
    '-Wl,--gc-sections',
    '-Wl,--strip-all',
    // The demo needs a few MB for the sieve; the default 64 KB stack is plenty
    // because the working set is heap-allocated.
    '-Wl,--initial-memory=8388608',
    '-Wl,--max-memory=67108864',
    '-o',
    output,
    join(here, 'sieve.c'),
  ];

  execFileSync(clang.path, args, { stdio: 'inherit' });
  return output;
}

// ------------------------------------------------------- the fallback module

/*
 * Memory map for the generated module.
 *
 * Kept well clear of the sieve area so a large `n` cannot walk back over the
 * argument strings or the output buffer.
 */
const ADDR = {
  argCount: 0,
  argBufSize: 4,
  argPointers: 16,
  argStrings: 128,
  iovec: 512,
  written: 520,
  digits: 600,
  strings: 1024,
  output: 2048,
  sieve: 65536,
};

const STRINGS = {
  intro: 'counting primes below ',
  piOpen: 'pi(',
  piClose: ') = ',
};

const MAX_N = 5_000_000;
/** sieve base + MAX_N, rounded up to whole 64 KiB pages, plus headroom. */
const PAGES = Math.ceil((ADDR.sieve + MAX_N + 65536) / 65536);

function buildFallbackModule() {
  const m = new ModuleBuilder();

  const tI32x4ToI32 = m.type([I32, I32, I32, I32], [I32]);
  const tI32x2ToI32 = m.type([I32, I32], [I32]);
  const tI32ToVoid = m.type([I32], []);
  const tI32ToI32 = m.type([I32], [I32]);
  const tVoid = m.type([], []);
  const tI32x2ToVoid = m.type([I32, I32], []);
  const tI32x3ToI32 = m.type([I32, I32, I32], [I32]);

  const WASI = 'wasi_snapshot_preview1';
  const fdWrite = m.importFunction(WASI, 'fd_write', tI32x4ToI32);
  const argsSizesGet = m.importFunction(WASI, 'args_sizes_get', tI32x2ToI32);
  const argsGet = m.importFunction(WASI, 'args_get', tI32x2ToI32);
  const procExit = m.importFunction(WASI, 'proc_exit', tI32ToVoid);

  m.memory(PAGES, PAGES * 2);

  // -- print(ptr, len) ----------------------------------------------------
  // Builds a one-element iovec and hands it to fd_write on stdout.
  const print = m.func(tI32x2ToVoid, 0, [
    ...op.i32Const(ADDR.iovec), ...op.localGet(0), ...op.i32Store(0),
    ...op.i32Const(ADDR.iovec + 4), ...op.localGet(1), ...op.i32Store(0),
    ...op.i32Const(1),              // fd 1 = stdout
    ...op.i32Const(ADDR.iovec),
    ...op.i32Const(1),              // one iovec
    ...op.i32Const(ADDR.written),
    ...op.call(fdWrite),
    ...op.drop,
  ]);

  // -- writeDecimal(value, ptr) -> ptr after the digits -------------------
  // Digits come out least-significant first, so they are staged in a scratch
  // buffer and copied back in reverse.
  const writeDecimal = m.func(tI32x2ToI32, 3, [
    // locals: 2 = value/2, 3 = length, 4 = index
    ...op.localGet(0), ...op.i32Eqz,
    ...op.if(),
      ...op.localGet(1), ...op.i32Const(48), ...op.i32Store8(0),
      ...op.localGet(1), ...op.i32Const(1), ...op.i32Add,
      ...op.return,
    ...op.end,

    ...op.localGet(0), ...op.localSet(2),
    ...op.i32Const(0), ...op.localSet(3),

    ...op.loop(),
      ...op.i32Const(ADDR.digits), ...op.localGet(3), ...op.i32Add,
      ...op.localGet(2), ...op.i32Const(10), ...op.i32RemS, ...op.i32Const(48), ...op.i32Add,
      ...op.i32Store8(0),
      ...op.localGet(2), ...op.i32Const(10), ...op.i32DivS, ...op.localSet(2),
      ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(3),
      ...op.localGet(2), ...op.i32Const(0), ...op.i32Ne,
      ...op.brIf(0),
    ...op.end,

    ...op.i32Const(0), ...op.localSet(4),
    ...op.loop(),
      ...op.localGet(1), ...op.localGet(4), ...op.i32Add,
      ...op.i32Const(ADDR.digits), ...op.localGet(3), ...op.i32Add,
        ...op.i32Const(1), ...op.i32Sub, ...op.localGet(4), ...op.i32Sub,
      ...op.i32Load8u(0),
      ...op.i32Store8(0),
      ...op.localGet(4), ...op.i32Const(1), ...op.i32Add, ...op.localSet(4),
      ...op.localGet(4), ...op.localGet(3), ...op.i32LtS,
      ...op.brIf(0),
    ...op.end,

    ...op.localGet(1), ...op.localGet(3), ...op.i32Add,
  ]);

  // -- copy(dst, src, len) -> dst + len ------------------------------------
  const copy = m.func(tI32x3ToI32, 1, [
    ...op.i32Const(0), ...op.localSet(3),
    ...op.localGet(2), ...op.i32Const(0), ...op.i32GtS,
    ...op.if(),
      ...op.loop(),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add,
        ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.i32Load8u(0),
        ...op.i32Store8(0),
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(3),
        ...op.localGet(3), ...op.localGet(2), ...op.i32LtS,
        ...op.brIf(0),
      ...op.end,
    ...op.end,
    ...op.localGet(0), ...op.localGet(2), ...op.i32Add,
  ]);

  // -- parseDecimal(ptr) -> value ------------------------------------------
  const parseDecimal = m.func(tI32ToI32, 2, [
    ...op.i32Const(0), ...op.localSet(1),
    ...op.block(),
      ...op.loop(),
        ...op.localGet(0), ...op.i32Load8u(0), ...op.localSet(2),
        // Leave the loop on the first byte that is not 0-9 (NUL included).
        ...op.localGet(2), ...op.i32Const(48), ...op.i32LtS, ...op.brIf(1),
        ...op.localGet(2), ...op.i32Const(57), ...op.i32GtS, ...op.brIf(1),
        ...op.localGet(1), ...op.i32Const(10), ...op.i32Mul,
        ...op.localGet(2), ...op.i32Const(48), ...op.i32Sub, ...op.i32Add,
        ...op.localSet(1),
        ...op.localGet(0), ...op.i32Const(1), ...op.i32Add, ...op.localSet(0),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.localGet(1),
  ]);

  // -- countPrimes(n) -> count ---------------------------------------------
  // A flat sieve rather than the segmented one in sieve.c. Hand-encoding the
  // segmented version would add a lot of opcodes for a demo that is bounded at
  // five million anyway; the C source remains the reference implementation.
  const countPrimes = m.func(tI32ToI32, 3, [
    // locals: 1 = i, 2 = j, 3 = count
    ...op.localGet(0), ...op.i32Const(2), ...op.i32LtS,
    ...op.if(),
      ...op.i32Const(0), ...op.return,
    ...op.end,

    // Clear the flag array. WebAssembly zeroes new pages, but this function
    // may be called more than once in one instance.
    ...op.i32Const(0), ...op.localSet(1),
    ...op.loop(),
      ...op.i32Const(ADDR.sieve), ...op.localGet(1), ...op.i32Add,
      ...op.i32Const(0), ...op.i32Store8(0),
      ...op.localGet(1), ...op.i32Const(1), ...op.i32Add, ...op.localSet(1),
      ...op.localGet(1), ...op.localGet(0), ...op.i32LeS,
      ...op.brIf(0),
    ...op.end,

    ...op.i32Const(0), ...op.localSet(3),
    ...op.i32Const(2), ...op.localSet(1),

    ...op.loop(),
      ...op.i32Const(ADDR.sieve), ...op.localGet(1), ...op.i32Add, ...op.i32Load8u(0),
      ...op.i32Eqz,
      ...op.if(),
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(3),
        // `i <= n / i` rather than `i * i <= n`: the multiplication overflows
        // i32 for i above 46341 and the comparison silently inverts.
        ...op.localGet(1), ...op.localGet(0), ...op.localGet(1), ...op.i32DivS, ...op.i32LeS,
        ...op.if(),
          ...op.localGet(1), ...op.localGet(1), ...op.i32Mul, ...op.localSet(2),
          ...op.loop(),
            ...op.i32Const(ADDR.sieve), ...op.localGet(2), ...op.i32Add,
            ...op.i32Const(1), ...op.i32Store8(0),
            ...op.localGet(2), ...op.localGet(1), ...op.i32Add, ...op.localSet(2),
            ...op.localGet(2), ...op.localGet(0), ...op.i32LeS,
            ...op.brIf(0),
          ...op.end,
        ...op.end,
      ...op.end,
      ...op.localGet(1), ...op.i32Const(1), ...op.i32Add, ...op.localSet(1),
      ...op.localGet(1), ...op.localGet(0), ...op.i32LeS,
      ...op.brIf(0),
    ...op.end,

    ...op.localGet(3),
  ]);

  // -- _start ---------------------------------------------------------------
  const introAt = ADDR.strings;
  const piOpenAt = introAt + STRINGS.intro.length;
  const piCloseAt = piOpenAt + STRINGS.piOpen.length;

  const start = m.func(tVoid, 3, [
    // locals: 0 = n, 1 = cursor, 2 = count
    ...op.i32Const(ADDR.argCount), ...op.i32Const(ADDR.argBufSize),
    ...op.call(argsSizesGet), ...op.drop,
    ...op.i32Const(ADDR.argPointers), ...op.i32Const(ADDR.argStrings),
    ...op.call(argsGet), ...op.drop,

    ...op.i32Const(1_000_000), ...op.localSet(0),

    // argv[1], when present.
    ...op.i32Const(ADDR.argCount), ...op.i32Load(0), ...op.i32Const(2), ...op.i32GeS,
    ...op.if(),
      ...op.i32Const(ADDR.argPointers + 4), ...op.i32Load(0),
      ...op.call(parseDecimal), ...op.localSet(0),
    ...op.end,

    // Clamp. The flag array is sized for MAX_N; a larger argument would write
    // past the end of linear memory and trap.
    ...op.localGet(0), ...op.i32Const(MAX_N), ...op.i32GtS,
    ...op.if(),
      ...op.i32Const(MAX_N), ...op.localSet(0),
    ...op.end,
    ...op.localGet(0), ...op.i32Const(0), ...op.i32LtS,
    ...op.if(),
      ...op.i32Const(0), ...op.localSet(0),
    ...op.end,

    // "counting primes below N\n"
    ...op.i32Const(ADDR.output), ...op.i32Const(introAt), ...op.i32Const(STRINGS.intro.length),
    ...op.call(copy), ...op.localSet(1),
    ...op.localGet(0), ...op.localGet(1), ...op.call(writeDecimal), ...op.localSet(1),
    ...op.localGet(1), ...op.i32Const(10), ...op.i32Store8(0),
    ...op.localGet(1), ...op.i32Const(1), ...op.i32Add, ...op.localSet(1),

    // Flush the first line before the slow part, so the demo shows progress.
    ...op.i32Const(ADDR.output), ...op.localGet(1), ...op.i32Const(ADDR.output), ...op.i32Sub,
    ...op.call(print),

    ...op.localGet(0), ...op.call(countPrimes), ...op.localSet(2),

    // "pi(N) = C\n"
    ...op.i32Const(ADDR.output), ...op.i32Const(piOpenAt), ...op.i32Const(STRINGS.piOpen.length),
    ...op.call(copy), ...op.localSet(1),
    ...op.localGet(0), ...op.localGet(1), ...op.call(writeDecimal), ...op.localSet(1),
    ...op.localGet(1), ...op.i32Const(piCloseAt), ...op.i32Const(STRINGS.piClose.length),
    ...op.call(copy), ...op.localSet(1),
    ...op.localGet(2), ...op.localGet(1), ...op.call(writeDecimal), ...op.localSet(1),
    ...op.localGet(1), ...op.i32Const(10), ...op.i32Store8(0),
    ...op.localGet(1), ...op.i32Const(1), ...op.i32Add, ...op.localSet(1),

    ...op.i32Const(ADDR.output), ...op.localGet(1), ...op.i32Const(ADDR.output), ...op.i32Sub,
    ...op.call(print),

    ...op.i32Const(0), ...op.call(procExit),
  ]);

  m.exportMemory('memory');
  m.exportFunction('_start', start);

  m.data(introAt, utf8(STRINGS.intro));
  m.data(piOpenAt, utf8(STRINGS.piOpen));
  m.data(piCloseAt, utf8(STRINGS.piClose));

  return m.emit();
}

// -------------------------------------------------------------------- main

function main() {
  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(manifestPath), { recursive: true });

  const clang = findClang();
  let source;

  if (clang) {
    console.log(`[wasm] compiling native/sieve.c with ${clang.path}`);
    compileWithClang(clang);
    source = 'wasi-sdk';
  } else {
    console.log('[wasm] no wasi-sdk found — emitting the generated fallback module');
    console.log('[wasm] install wasi-sdk and set WASI_SDK_PATH to build from native/sieve.c');
    writeFileSync(join(outDir, 'sieve.wasm'), buildFallbackModule());
    source = 'generated';
  }

  const bytes = readFileSync(join(outDir, 'sieve.wasm'));
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const manifest = {
    _comment:
      'Generated by native/build.mjs. The demo registry reads sizes and digests from here ' +
      'so the browser can verify an artifact it downloads.',
    'sieve.wasm': { bytes: bytes.length, sha256, source, builtAt: new Date().toISOString() },
  };

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[wasm] public/wasm/sieve.wasm  ${bytes.length} bytes  sha256:${sha256.slice(0, 16)}…`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('build.mjs')) {
  main();
}

export { buildFallbackModule };
