/**
 * A minimal WASI preview-1 shim.
 *
 * `wasi-libc` programs import about thirty functions from
 * `wasi_snapshot_preview1`. A console program that reads stdin, writes stdout
 * and exits touches perhaps eight of them; the rest exist so the module links.
 * Implementing that subset directly is roughly 200 lines and pulls in no
 * dependency — the alternative, a full WASI polyfill package, is tens of
 * thousands of lines of filesystem emulation for programs that never open a
 * file.
 *
 * Everything unimplemented returns ENOSYS rather than trapping, so a program
 * that probes for a capability degrades instead of crashing.
 *
 * Deliberately absent: any real filesystem, any network, any clock finer than
 * the page's own. A demo cannot read your disk because there is no disk here
 * to read.
 */

// ------------------------------------------------------------------- errno

const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_INVAL = 28;
const ERRNO_NOSYS = 52;
const ERRNO_NOENT = 44;

const FD_STDIN = 0;
const FD_STDOUT = 1;
const FD_STDERR = 2;

/** Thrown by `proc_exit` to unwind out of `_start`. */
export class WasiExit extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`exited with code ${code}`);
    this.name = 'WasiExit';
    this.code = code;
  }
}

export interface WasiOptions {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  /** Called with each chunk written to fd 1 or 2. */
  readonly onOutput: (stream: 'stdout' | 'stderr', text: string) => void;
  /** Hard ceiling on total output bytes. Prevents a print loop eating memory. */
  readonly maxOutputBytes: number;
}

export class OutputLimitExceeded extends Error {
  constructor() {
    super('output limit exceeded');
    this.name = 'OutputLimitExceeded';
  }
}

export class Wasi {
  #memory: WebAssembly.Memory | null = null;
  #stdinBytes: Uint8Array;
  #stdinOffset = 0;
  #outputBytes = 0;
  readonly #decoder = new TextDecoder('utf-8', { fatal: false });
  readonly #encoder = new TextEncoder();
  readonly #argv: readonly string[];
  readonly #env: readonly string[];
  readonly #options: WasiOptions;

  constructor(options: WasiOptions) {
    this.#options = options;
    this.#argv = options.args;
    this.#env = Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${v}`);
    this.#stdinBytes = this.#encoder.encode(options.stdin ?? '');
  }

  /** Must be called with the instance's exported memory before `start`. */
  bind(memory: WebAssembly.Memory): void {
    this.#memory = memory;
  }

  get #view(): DataView {
    if (!this.#memory) throw new Error('WASI memory not bound');
    return new DataView(this.#memory.buffer);
  }

  get #bytes(): Uint8Array {
    if (!this.#memory) throw new Error('WASI memory not bound');
    return new Uint8Array(this.#memory.buffer);
  }

  #write(stream: 'stdout' | 'stderr', bytes: Uint8Array): void {
    this.#outputBytes += bytes.length;
    if (this.#outputBytes > this.#options.maxOutputBytes) throw new OutputLimitExceeded();
    this.#options.onOutput(stream, this.#decoder.decode(bytes, { stream: true }));
  }

  /**
   * Run a module's entry point.
   *
   * Handles both shapes wasi-sdk emits: `_start` for a command (a `main`), and
   * `_initialize` for a reactor (a library of exports). Which one you get
   * depends on whether clang was passed `-mexec-model=reactor`.
   */
  async start(instance: WebAssembly.Instance): Promise<number> {
    const exports = instance.exports as Record<string, unknown>;
    const memory = exports.memory;
    if (!(memory instanceof WebAssembly.Memory)) {
      throw new Error('module does not export a linear memory');
    }
    this.bind(memory);

    if (typeof exports._initialize === 'function') {
      (exports._initialize as () => void)();
    }

    const start = exports._start ?? exports.main;
    if (typeof start !== 'function') {
      throw new Error('module exports neither _start nor main');
    }

    try {
      (start as () => void)();
      return 0;
    } catch (error) {
      // proc_exit(0) is the normal path for a C `main` that returns.
      if (error instanceof WasiExit) return error.code;
      throw error;
    }
  }

  /** The import object to instantiate the module with. */
  get imports(): WebAssembly.Imports {
    return { wasi_snapshot_preview1: this.#snapshotPreview1() };
  }

  #snapshotPreview1(): WebAssembly.ModuleImports {
    const encoder = this.#encoder;

    /** Write a list of strings in the (pointers, buffer) layout WASI uses. */
    const writeStringList = (list: readonly string[], ptrsPtr: number, bufPtr: number): number => {
      const view = this.#view;
      const bytes = this.#bytes;
      let cursor = bufPtr;
      for (let i = 0; i < list.length; i++) {
        view.setUint32(ptrsPtr + i * 4, cursor, true);
        const encoded = encoder.encode(`${list[i]}\0`);
        bytes.set(encoded, cursor);
        cursor += encoded.length;
      }
      return ERRNO_SUCCESS;
    };

    const sizesOf = (list: readonly string[], countPtr: number, sizePtr: number): number => {
      const view = this.#view;
      view.setUint32(countPtr, list.length, true);
      view.setUint32(
        sizePtr,
        list.reduce((n, s) => n + encoder.encode(s).length + 1, 0),
        true
      );
      return ERRNO_SUCCESS;
    };

    return {
      // -- process ---------------------------------------------------------
      proc_exit: (code: number): never => {
        throw new WasiExit(code);
      },

      args_sizes_get: (countPtr: number, sizePtr: number): number =>
        sizesOf(this.#argv, countPtr, sizePtr),
      args_get: (ptrsPtr: number, bufPtr: number): number =>
        writeStringList(this.#argv, ptrsPtr, bufPtr),

      environ_sizes_get: (countPtr: number, sizePtr: number): number =>
        sizesOf(this.#env, countPtr, sizePtr),
      environ_get: (ptrsPtr: number, bufPtr: number): number =>
        writeStringList(this.#env, ptrsPtr, bufPtr),

      // -- output ----------------------------------------------------------
      /** Gathered write. `iovs` is an array of (pointer, length) pairs. */
      fd_write: (fd: number, iovsPtr: number, iovsLen: number, writtenPtr: number): number => {
        if (fd !== FD_STDOUT && fd !== FD_STDERR) return ERRNO_BADF;
        const view = this.#view;
        const bytes = this.#bytes;
        let written = 0;

        for (let i = 0; i < iovsLen; i++) {
          const base = view.getUint32(iovsPtr + i * 8, true);
          const len = view.getUint32(iovsPtr + i * 8 + 4, true);
          if (len === 0) continue;
          // `slice`, not `subarray`: the caller may reuse the buffer, and
          // memory can be detached by a later grow.
          this.#write(fd === FD_STDOUT ? 'stdout' : 'stderr', bytes.slice(base, base + len));
          written += len;
        }

        view.setUint32(writtenPtr, written, true);
        return ERRNO_SUCCESS;
      },

      // -- input -----------------------------------------------------------
      fd_read: (fd: number, iovsPtr: number, iovsLen: number, readPtr: number): number => {
        if (fd !== FD_STDIN) return ERRNO_BADF;
        const view = this.#view;
        const bytes = this.#bytes;
        let total = 0;

        for (let i = 0; i < iovsLen; i++) {
          const base = view.getUint32(iovsPtr + i * 8, true);
          const len = view.getUint32(iovsPtr + i * 8 + 4, true);
          const available = this.#stdinBytes.length - this.#stdinOffset;
          if (available <= 0) break;

          const n = Math.min(len, available);
          bytes.set(this.#stdinBytes.subarray(this.#stdinOffset, this.#stdinOffset + n), base);
          this.#stdinOffset += n;
          total += n;
          if (n < len) break;
        }

        view.setUint32(readPtr, total, true);
        return ERRNO_SUCCESS;
      },

      // -- descriptors -----------------------------------------------------
      /**
       * wasi-libc calls this on the standard descriptors during startup to
       * decide whether stdout is a terminal (and therefore line-buffered).
       * Reporting a character device keeps output flowing promptly instead of
       * being held until the program exits.
       */
      fd_fdstat_get: (fd: number, statPtr: number): number => {
        if (fd > FD_STDERR) return ERRNO_BADF;
        const view = this.#view;
        view.setUint8(statPtr, 2); // filetype: character device
        view.setUint16(statPtr + 2, 0, true); // flags
        view.setBigUint64(statPtr + 8, 0n, true); // rights base
        view.setBigUint64(statPtr + 16, 0n, true); // rights inheriting
        return ERRNO_SUCCESS;
      },

      fd_fdstat_set_flags: (): number => ERRNO_SUCCESS,
      fd_prestat_get: (): number => ERRNO_BADF,
      fd_prestat_dir_name: (): number => ERRNO_BADF,
      fd_close: (fd: number): number => (fd <= FD_STDERR ? ERRNO_SUCCESS : ERRNO_BADF),
      fd_seek: (): number => ERRNO_INVAL, // stdio is not seekable
      fd_sync: (): number => ERRNO_SUCCESS,
      fd_datasync: (): number => ERRNO_SUCCESS,
      fd_filestat_get: (): number => ERRNO_NOSYS,
      fd_readdir: (): number => ERRNO_NOSYS,
      fd_pread: (): number => ERRNO_NOSYS,
      fd_pwrite: (): number => ERRNO_NOSYS,
      fd_renumber: (): number => ERRNO_NOSYS,
      fd_tell: (): number => ERRNO_NOSYS,
      fd_advise: (): number => ERRNO_SUCCESS,
      fd_allocate: (): number => ERRNO_NOSYS,

      // -- filesystem: there isn't one --------------------------------------
      path_open: (): number => ERRNO_NOENT,
      path_filestat_get: (): number => ERRNO_NOENT,
      path_create_directory: (): number => ERRNO_NOSYS,
      path_remove_directory: (): number => ERRNO_NOSYS,
      path_unlink_file: (): number => ERRNO_NOSYS,
      path_rename: (): number => ERRNO_NOSYS,
      path_readlink: (): number => ERRNO_NOSYS,
      path_symlink: (): number => ERRNO_NOSYS,
      path_link: (): number => ERRNO_NOSYS,
      path_filestat_set_times: (): number => ERRNO_NOSYS,

      // -- time -------------------------------------------------------------
      /**
       * Millisecond resolution, not `performance.now()`'s microseconds.
       *
       * High-resolution timers in a shared context are the raw material for
       * cache-timing side channels. A demo that benchmarks a sieve does not
       * need better than a millisecond, so it does not get better.
       */
      clock_time_get: (_id: number, _precision: bigint, resultPtr: number): number => {
        this.#view.setBigUint64(resultPtr, BigInt(Date.now()) * 1_000_000n, true);
        return ERRNO_SUCCESS;
      },
      clock_res_get: (_id: number, resultPtr: number): number => {
        this.#view.setBigUint64(resultPtr, 1_000_000n, true);
        return ERRNO_SUCCESS;
      },

      // -- randomness --------------------------------------------------------
      random_get: (ptr: number, len: number): number => {
        // Real CSPRNG. A demo that seeds a PRNG should get real entropy.
        crypto.getRandomValues(this.#bytes.subarray(ptr, ptr + len));
        return ERRNO_SUCCESS;
      },

      // -- scheduling --------------------------------------------------------
      /** No threads, so yielding is a no-op rather than an error. */
      sched_yield: (): number => ERRNO_SUCCESS,
      /** Blocking waits cannot be honoured synchronously; report unsupported. */
      poll_oneoff: (): number => ERRNO_NOSYS,

      // -- sockets -----------------------------------------------------------
      sock_accept: (): number => ERRNO_NOSYS,
      sock_recv: (): number => ERRNO_NOSYS,
      sock_send: (): number => ERRNO_NOSYS,
      sock_shutdown: (): number => ERRNO_NOSYS,
    };
  }
}

/**
 * Fetch and instantiate a `.wasm`, verifying its hash if one was published.
 *
 * `instantiateStreaming` compiles as the bytes arrive, so a 200 KB module is
 * ready almost as soon as it has downloaded. It is only used when there is no
 * digest to check — verifying requires the complete buffer first, and a
 * correct module beats a fast one.
 */
export async function instantiateWasi(
  url: string,
  wasi: Wasi,
  options: { sha256?: string; onProgress?: (loaded: number, total: number) => void } = {}
): Promise<WebAssembly.Instance> {
  const response = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
  if (!response.ok) throw new Error(`failed to fetch ${url}: HTTP ${response.status}`);

  if (!options.sha256 && !options.onProgress && typeof WebAssembly.instantiateStreaming === 'function') {
    const { instance } = await WebAssembly.instantiateStreaming(response, wasi.imports);
    return instance;
  }

  const total = Number(response.headers.get('content-length') ?? 0);
  const buffer = await readWithProgress(response, total, options.onProgress);

  if (options.sha256) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (hex !== options.sha256.toLowerCase()) {
      throw new Error('WebAssembly artifact failed its integrity check');
    }
  }

  const { instance } = await WebAssembly.instantiate(buffer, wasi.imports);
  return instance;
}

async function readWithProgress(
  response: Response,
  total: number,
  onProgress?: (loaded: number, total: number) => void
): Promise<ArrayBuffer> {
  if (!response.body || !onProgress) return response.arrayBuffer();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded, total);
  }

  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out.buffer;
}
