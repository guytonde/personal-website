/**
 * A minimal WebAssembly binary encoder.
 *
 * Used by native/build.mjs to emit a working `sieve.wasm` when no wasi-sdk is
 * installed, so a fresh clone can run the C demo without first downloading a
 * 100 MB toolchain. When wasi-sdk *is* present, clang builds native/sieve.c
 * instead and this file is not used.
 *
 * It encodes the sections a WASI command module needs — types, imports,
 * functions, memory, exports, code and data — and nothing else. No optimiser,
 * no validator, no name section. The binary format is a handful of LEB128
 * vectors; the whole thing is about as complicated as a JSON serialiser.
 *
 * Reference: WebAssembly Core Specification 2.0, §5 (Binary Format).
 */

// ------------------------------------------------------------------- LEB128

/** Unsigned LEB128. Used for every length, index and offset. */
export function uleb(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

/** Signed LEB128. Used for `i32.const`, which takes a signed operand. */
export function sleb(value) {
  const out = [];
  let v = value | 0;
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0 && !signBit) || (v === -1 && signBit)) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

const utf8 = (s) => [...new TextEncoder().encode(s)];

/** A vector: element count, then the elements. */
const vec = (items) => [...uleb(items.length), ...items.flat()];

/** A name: byte length, then UTF-8. */
const name = (s) => {
  const bytes = utf8(s);
  return [...uleb(bytes.length), ...bytes];
};

const section = (id, body) => [id, ...uleb(body.length), ...body];

// --------------------------------------------------------------- value types

export const I32 = 0x7f;
const FUNC_TYPE = 0x60;
const EMPTY_BLOCK = 0x40;

// ------------------------------------------------------------------ opcodes

export const op = {
  end: [0x0b],
  block: (bt = EMPTY_BLOCK) => [0x02, bt],
  loop: (bt = EMPTY_BLOCK) => [0x03, bt],
  if: (bt = EMPTY_BLOCK) => [0x04, bt],
  else: [0x05],
  br: (depth) => [0x0c, ...uleb(depth)],
  brIf: (depth) => [0x0d, ...uleb(depth)],
  return: [0x0f],
  call: (index) => [0x10, ...uleb(index)],
  drop: [0x1a],

  localGet: (i) => [0x20, ...uleb(i)],
  localSet: (i) => [0x21, ...uleb(i)],
  localTee: (i) => [0x22, ...uleb(i)],

  // Memory accesses carry an alignment hint and a static offset.
  i32Load: (offset = 0, align = 2) => [0x28, ...uleb(align), ...uleb(offset)],
  i32Load8u: (offset = 0) => [0x2d, 0x00, ...uleb(offset)],
  i32Store: (offset = 0, align = 2) => [0x36, ...uleb(align), ...uleb(offset)],
  i32Store8: (offset = 0) => [0x3a, 0x00, ...uleb(offset)],

  i32Const: (v) => [0x41, ...sleb(v)],

  i32Eqz: [0x45],
  i32Eq: [0x46],
  i32Ne: [0x47],
  i32LtS: [0x48],
  i32GtS: [0x4a],
  i32LeS: [0x4c],
  i32GeS: [0x4e],

  i32Add: [0x6a],
  i32Sub: [0x6b],
  i32Mul: [0x6c],
  i32DivS: [0x6d],
  i32RemS: [0x6f],
};

// ------------------------------------------------------------------ builder

export class ModuleBuilder {
  #types = [];
  #imports = [];
  #functions = [];
  #exports = [];
  #code = [];
  #data = [];
  #memory = null;
  #importedFunctionCount = 0;

  /** Intern a function type, returning its index. */
  type(params, results) {
    const encoded = [FUNC_TYPE, ...vec(params.map((p) => [p])), ...vec(results.map((r) => [r]))];
    const key = encoded.join(',');
    const existing = this.#types.findIndex((t) => t.join(',') === key);
    if (existing !== -1) return existing;
    this.#types.push(encoded);
    return this.#types.length - 1;
  }

  /**
   * Declare an imported function.
   *
   * Imports occupy the low function indices, so every import must be declared
   * before any local function — otherwise the indices a `call` refers to shift
   * underneath it.
   */
  importFunction(module, field, typeIndex) {
    if (this.#functions.length > 0) {
      throw new Error('all imports must be declared before the first local function');
    }
    this.#imports.push([...name(module), ...name(field), 0x00, ...uleb(typeIndex)]);
    return this.#importedFunctionCount++;
  }

  memory(minPages, maxPages) {
    this.#memory = maxPages === undefined
      ? [0x00, ...uleb(minPages)]
      : [0x01, ...uleb(minPages), ...uleb(maxPages)];
  }

  /**
   * Add a local function.
   *
   * `locals` is a count of i32 locals beyond the parameters; they are
   * zero-initialised, as the specification requires.
   */
  func(typeIndex, localCount, body) {
    const index = this.#importedFunctionCount + this.#functions.length;
    this.#functions.push(uleb(typeIndex));

    const localDeclarations = localCount > 0 ? vec([[...uleb(localCount), I32]]) : vec([]);
    const bytes = [...localDeclarations, ...body, ...op.end];
    this.#code.push([...uleb(bytes.length), ...bytes]);

    return index;
  }

  exportFunction(exportName, functionIndex) {
    this.#exports.push([...name(exportName), 0x00, ...uleb(functionIndex)]);
  }

  exportMemory(exportName) {
    this.#exports.push([...name(exportName), 0x02, 0x00]);
  }

  /** An active data segment: bytes copied into memory at instantiation. */
  data(offset, bytes) {
    const init = [...op.i32Const(offset), ...op.end];
    const payload = [...bytes];
    this.#data.push([0x00, ...init, ...uleb(payload.length), ...payload]);
  }

  emit() {
    if (!this.#memory) throw new Error('module declares no memory');

    const out = [
      0x00, 0x61, 0x73, 0x6d, // \0asm
      0x01, 0x00, 0x00, 0x00, // version 1
    ];

    // Section order is fixed by the specification and is not negotiable.
    out.push(...section(1, vec(this.#types)));
    if (this.#imports.length > 0) out.push(...section(2, vec(this.#imports)));
    out.push(...section(3, vec(this.#functions)));
    out.push(...section(5, vec([this.#memory])));
    out.push(...section(7, vec(this.#exports)));
    out.push(...section(10, vec(this.#code)));
    if (this.#data.length > 0) out.push(...section(11, vec(this.#data)));

    return new Uint8Array(out);
  }
}

export { utf8, vec, name };
