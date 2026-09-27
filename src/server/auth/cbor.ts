/**
 * A minimal CBOR decoder — just enough for WebAuthn.
 *
 * WebAuthn needs exactly two CBOR structures: the attestation object (a map of
 * three keys) and the COSE public key inside it (a map of small integer keys).
 * A general-purpose CBOR library is several thousand lines of parsing code
 * handling tags, big numbers, indefinite-length streams and floats, all of it
 * running before authentication — which is a large attack surface to adopt for
 * a job this small.
 *
 * Deliberately not supported: tags, indefinite-length items, and 64-bit
 * integers above 2^53. Each throws rather than being approximated, because a
 * decoder that silently mangles input is worse than one that refuses it.
 *
 * Reference: RFC 8949.
 */

export class CborError extends Error {
  constructor(message: string) {
    super(`CBOR: ${message}`);
    this.name = 'CborError';
  }
}

export type CborValue =
  | number
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | CborValue[]
  | Map<number | string, CborValue>;

interface Cursor {
  readonly view: DataView;
  readonly bytes: Uint8Array;
  offset: number;
}

const MAJOR_UNSIGNED = 0;
const MAJOR_NEGATIVE = 1;
const MAJOR_BYTES = 2;
const MAJOR_TEXT = 3;
const MAJOR_ARRAY = 4;
const MAJOR_MAP = 5;
const MAJOR_SIMPLE = 7;

function need(c: Cursor, n: number): void {
  if (c.offset + n > c.bytes.length) throw new CborError('unexpected end of input');
}

/** Read the argument that follows an initial byte's additional-information bits. */
function readArgument(c: Cursor, info: number): number {
  if (info < 24) return info;

  switch (info) {
    case 24:
      need(c, 1);
      return c.view.getUint8(c.offset++);
    case 25: {
      need(c, 2);
      const v = c.view.getUint16(c.offset, false);
      c.offset += 2;
      return v;
    }
    case 26: {
      need(c, 4);
      const v = c.view.getUint32(c.offset, false);
      c.offset += 4;
      return v;
    }
    case 27: {
      need(c, 8);
      const v = c.view.getBigUint64(c.offset, false);
      c.offset += 8;
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new CborError('64-bit integer exceeds the safe range');
      }
      return Number(v);
    }
    case 31:
      throw new CborError('indefinite-length items are not supported');
    default:
      throw new CborError(`reserved additional information ${info}`);
  }
}

function decodeItem(c: Cursor, depth: number): CborValue {
  // WebAuthn structures are three levels deep at most. A bound stops a hostile
  // input from recursing until the stack gives out.
  if (depth > 16) throw new CborError('nesting too deep');
  need(c, 1);

  const initial = c.view.getUint8(c.offset++);
  const major = initial >> 5;
  const info = initial & 0x1f;

  switch (major) {
    case MAJOR_UNSIGNED:
      return readArgument(c, info);

    case MAJOR_NEGATIVE:
      return -1 - readArgument(c, info);

    case MAJOR_BYTES: {
      const len = readArgument(c, info);
      need(c, len);
      const out = c.bytes.subarray(c.offset, c.offset + len);
      c.offset += len;
      return out;
    }

    case MAJOR_TEXT: {
      const len = readArgument(c, info);
      need(c, len);
      const out = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        c.bytes.subarray(c.offset, c.offset + len)
      );
      c.offset += len;
      return out;
    }

    case MAJOR_ARRAY: {
      const len = readArgument(c, info);
      if (len > 1024) throw new CborError('array too long');
      const out: CborValue[] = [];
      for (let i = 0; i < len; i++) out.push(decodeItem(c, depth + 1));
      return out;
    }

    case MAJOR_MAP: {
      const len = readArgument(c, info);
      if (len > 1024) throw new CborError('map too large');
      const out = new Map<number | string, CborValue>();
      for (let i = 0; i < len; i++) {
        const key = decodeItem(c, depth + 1);
        if (typeof key !== 'number' && typeof key !== 'string') {
          throw new CborError('map keys must be integers or strings');
        }
        // Duplicate keys are how you smuggle a second value past a validator
        // that only looks at the first.
        if (out.has(key)) throw new CborError('duplicate map key');
        out.set(key, decodeItem(c, depth + 1));
      }
      return out;
    }

    case MAJOR_SIMPLE:
      switch (info) {
        case 20: return false;
        case 21: return true;
        case 22: return null;
        case 23: return undefined;
        case 25: case 26: case 27:
          throw new CborError('floating point values are not supported');
        default:
          throw new CborError(`unsupported simple value ${info}`);
      }

    default:
      throw new CborError(`unsupported major type ${major}`);
  }
}

/**
 * Decode one CBOR item.
 *
 * `allowTrailing` exists for the attestation object, whose `authData` is a
 * byte string this decoder hands back as a subarray; nothing should follow the
 * top-level map, and by default trailing bytes are an error.
 */
export function decodeCbor(bytes: Uint8Array, allowTrailing = false): CborValue {
  const c: Cursor = {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    offset: 0,
  };
  const value = decodeItem(c, 0);
  if (!allowTrailing && c.offset !== bytes.length) {
    throw new CborError(`${bytes.length - c.offset} trailing bytes`);
  }
  return value;
}

export function expectMap(value: CborValue): Map<number | string, CborValue> {
  if (!(value instanceof Map)) throw new CborError('expected a map');
  return value;
}

export function expectBytes(value: CborValue | undefined, field: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new CborError(`expected ${field} to be a byte string`);
  return value;
}

export function expectInt(value: CborValue | undefined, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new CborError(`expected ${field} to be an integer`);
  }
  return value;
}
