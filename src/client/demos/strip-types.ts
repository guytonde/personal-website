/**
 * TypeScript type erasure for the browser.
 *
 * What this is
 * ------------
 * A scanner that removes type syntax and leaves the JavaScript. It is *not* a
 * type checker and not a compiler: no inference, no diagnostics, no downlevel
 * emit. `strip-types` erases, it does not validate.
 *
 * Why not the real compiler
 * -------------------------
 * `typescript.js` is about 8 MB, and `esbuild-wasm` about 11 MB. Either would
 * be correct, and either would mean shipping a compiler to run a fifty-line
 * demo. This file is ~250 lines and handles the syntax that appears in
 * readable example code, which is the job it actually has.
 *
 * If you want real transpilation — and for a full playground you eventually
 * will — docs/DEMOS.md has the drop-in replacement. The runtime adapter
 * interface does not change.
 *
 * Known limitations, all deliberate:
 *
 *   - `enum` is not transformed. Enums emit runtime code, so erasure is the
 *     wrong operation; they are rejected with a clear message instead of
 *     silently producing a ReferenceError.
 *   - Parameter properties (`constructor(private x: number)`) are not expanded.
 *   - Decorators are left alone, which means they reach the engine as-is.
 *   - `a < b > (c)` is ambiguous without a type checker. It is read as a
 *     generic call, as every other fast erasure tool does.
 *   - Namespaces and `declare module` are not supported.
 */

export class TypeStripError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TypeStripError';
  }
}

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;

/** Tokens after which a `/` begins a regular expression, not a division. */
const REGEX_PRECEDERS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do',
  'else', 'yield', 'await',
]);

/** Keywords that introduce a declaration erased in its entirety. */
const ERASED_DECLARATIONS = new Set(['interface', 'declare', 'namespace', 'module']);

/** Contextual keywords that may only be followed by a type. */
const TYPE_OPERATORS = new Set(['keyof', 'typeof', 'infer', 'readonly', 'extends', 'in', 'is', 'asserts']);

interface Scanner {
  readonly src: string;
  i: number;
  out: string[];
  /** Last non-whitespace, non-comment character emitted. Drives disambiguation. */
  lastSignificant: string;
  /** Last identifier emitted, for keyword-sensitive decisions. */
  lastWord: string;
  /** Depth of `{}` that are code blocks, so top-level detection works. */
  braceDepth: number;
  /** Depth of `()` and `[]`, so a `,` inside a call is not a statement end. */
  parenDepth: number;
}

export function stripTypes(source: string): string {
  const s: Scanner = {
    src: source,
    i: 0,
    out: [],
    lastSignificant: '',
    lastWord: '',
    braceDepth: 0,
    parenDepth: 0,
  };

  while (s.i < s.src.length) {
    const c = s.src[s.i]!;

    // Whitespace and comments pass through untouched so line numbers in a
    // stack trace still point at the user's code.
    if (c === '/' && (s.src[s.i + 1] === '/' || s.src[s.i + 1] === '*')) {
      copyComment(s);
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      copyString(s, c);
      continue;
    }
    if (c === '/' && regexAllowed(s)) {
      copyRegex(s);
      continue;
    }
    if (/\s/.test(c)) {
      s.out.push(c);
      s.i++;
      continue;
    }

    if (ID_START.test(c)) {
      const word = readWord(s);

      if (word === 'enum' || (word === 'const' && peekWord(s) === 'enum')) {
        throw new TypeStripError(
          '`enum` cannot be erased — it generates runtime code. Use a `const` object with ' +
            '`as const` instead, which this stripper handles.'
        );
      }

      // `import type` / `export type` — erase the whole statement.
      if ((word === 'import' || word === 'export') && peekWord(s) === 'type') {
        skipToStatementEnd(s);
        continue;
      }

      // `type X = ...` — but not a variable literally called `type`.
      if (word === 'type' && atStatementStart(s) && startsIdentifier(peekWord(s))) {
        skipToStatementEnd(s);
        continue;
      }

      if (ERASED_DECLARATIONS.has(word) && atStatementStart(s)) {
        skipDeclaration(s);
        continue;
      }

      // Modifiers with no runtime meaning.
      if (
        (word === 'public' || word === 'private' || word === 'protected' || word === 'readonly' ||
          word === 'abstract' || word === 'override') &&
        s.braceDepth > 0 &&
        startsIdentifier(peekWord(s))
      ) {
        skipWhitespace(s);
        continue;
      }

      if (word === 'as' || word === 'satisfies') {
        skipType(s, 'expression');
        continue;
      }

      if (word === 'implements') {
        skipType(s, 'heritage');
        continue;
      }

      emitWord(s, word);
      continue;
    }

    // `:` introduces a type unless it belongs to an object literal, a ternary,
    // or a label.
    if (c === ':' && typeAnnotationFollows(s)) {
      s.i++;
      skipType(s, s.lastSignificant === ')' ? 'return' : 'annotation');
      continue;
    }

    // Non-null assertion: `x!.y`, `foo()!`. Not `!==` and not a unary `!`.
    if (c === '!' && s.src[s.i + 1] !== '=' && isPostfixPosition(s)) {
      s.i++;
      continue;
    }

    // `?` in `name?: T` and `method?()`. Not the ternary operator.
    if (c === '?' && optionalMarkerFollows(s)) {
      s.i++;
      continue;
    }

    if (c === '<' && genericsFollow(s)) {
      skipBalanced(s, '<', '>');
      continue;
    }

    if (c === '{') s.braceDepth++;
    if (c === '}') s.braceDepth = Math.max(0, s.braceDepth - 1);
    if (c === '(' || c === '[') s.parenDepth++;
    if (c === ')' || c === ']') s.parenDepth = Math.max(0, s.parenDepth - 1);

    s.out.push(c);
    s.lastSignificant = c;
    s.lastWord = '';
    s.i++;
  }

  return s.out.join('');
}

// ------------------------------------------------------------------ copying

function copyComment(s: Scanner): void {
  const block = s.src[s.i + 1] === '*';
  const end = block ? s.src.indexOf('*/', s.i + 2) : s.src.indexOf('\n', s.i);
  const stop = end === -1 ? s.src.length : block ? end + 2 : end;
  s.out.push(s.src.slice(s.i, stop));
  s.i = stop;
}

function copyString(s: Scanner, quote: string): void {
  const start = s.i;
  s.i++;
  let templateDepth = 0;

  while (s.i < s.src.length) {
    const c = s.src[s.i]!;
    if (c === '\\') {
      s.i += 2;
      continue;
    }
    if (quote === '`') {
      // `${ ... }` holds ordinary expressions, which may themselves contain
      // type syntax. Copy the literal text and recurse into each hole.
      if (c === '$' && s.src[s.i + 1] === '{') {
        s.out.push(s.src.slice(start === s.i ? start : start, s.i));
        const holeStart = s.i + 2;
        let depth = 1;
        let j = holeStart;
        while (j < s.src.length && depth > 0) {
          const d = s.src[j]!;
          if (d === '{') depth++;
          else if (d === '}') depth--;
          else if (d === '"' || d === "'" || d === '`') {
            j = skipStringFrom(s.src, j);
            continue;
          }
          j++;
        }
        s.out.push('${', stripTypes(s.src.slice(holeStart, j - 1)), '}');
        s.i = j;
        return copyTemplateRest(s, quote);
      }
      if (c === '`' && templateDepth === 0) {
        s.i++;
        s.out.push(s.src.slice(start, s.i));
        s.lastSignificant = '`';
        return;
      }
    } else if (c === quote) {
      s.i++;
      s.out.push(s.src.slice(start, s.i));
      s.lastSignificant = quote;
      s.lastWord = '';
      return;
    } else if (c === '\n') {
      break;
    }
    s.i++;
  }

  s.out.push(s.src.slice(start, s.i));
  s.lastSignificant = quote;
}

/** Continue a template literal after an interpolation hole was handled. */
function copyTemplateRest(s: Scanner, quote: string): void {
  const start = s.i;
  while (s.i < s.src.length) {
    const c = s.src[s.i]!;
    if (c === '\\') {
      s.i += 2;
      continue;
    }
    if (c === '$' && s.src[s.i + 1] === '{') {
      s.out.push(s.src.slice(start, s.i));
      return copyString(s, quote === '`' ? '`' : quote);
    }
    if (c === '`') {
      s.i++;
      s.out.push(s.src.slice(start, s.i));
      s.lastSignificant = '`';
      return;
    }
    s.i++;
  }
  s.out.push(s.src.slice(start, s.i));
}

function skipStringFrom(src: string, start: number): number {
  const quote = src[start]!;
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2;
      continue;
    }
    if (src[i] === quote) return i + 1;
    i++;
  }
  return i;
}

function copyRegex(s: Scanner): void {
  const start = s.i;
  s.i++;
  let inClass = false;
  while (s.i < s.src.length) {
    const c = s.src[s.i]!;
    if (c === '\\') {
      s.i += 2;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      s.i++;
      while (s.i < s.src.length && /[a-z]/.test(s.src[s.i]!)) s.i++;
      break;
    } else if (c === '\n') break;
    s.i++;
  }
  s.out.push(s.src.slice(start, s.i));
  s.lastSignificant = '/';
  s.lastWord = '';
}

// ----------------------------------------------------------------- reading

function readWord(s: Scanner): string {
  const start = s.i;
  while (s.i < s.src.length && ID_PART.test(s.src[s.i]!)) s.i++;
  return s.src.slice(start, s.i);
}

function emitWord(s: Scanner, word: string): void {
  s.out.push(word);
  s.lastSignificant = word[word.length - 1]!;
  s.lastWord = word;
}

function peekWord(s: Scanner): string {
  let j = s.i;
  while (j < s.src.length && /\s/.test(s.src[j]!)) j++;
  const start = j;
  while (j < s.src.length && ID_PART.test(s.src[j]!)) j++;
  return s.src.slice(start, j);
}

function peekChar(s: Scanner, from = s.i): string {
  let j = from;
  while (j < s.src.length && /\s/.test(s.src[j]!)) j++;
  return s.src[j] ?? '';
}

function skipWhitespace(s: Scanner): void {
  while (s.i < s.src.length && /\s/.test(s.src[s.i]!)) {
    s.out.push(s.src[s.i]!);
    s.i++;
  }
}

function startsIdentifier(word: string): boolean {
  return word.length > 0 && ID_START.test(word[0]!);
}

function atStatementStart(s: Scanner): boolean {
  return s.lastSignificant === '' || s.lastSignificant === ';' || s.lastSignificant === '}' ||
    s.lastSignificant === '{' || s.lastWord === 'export' || s.lastWord === 'default';
}

// ------------------------------------------------------------- disambiguation

function regexAllowed(s: Scanner): boolean {
  if (s.lastWord && REGEX_PRECEDING_KEYWORDS.has(s.lastWord)) return true;
  if (s.lastSignificant === '') return true;
  return REGEX_PRECEDERS.has(s.lastSignificant);
}

/**
 * Does this `:` start a type annotation?
 *
 * It does not when it is the ternary's second half (`a ? b : c`) or an object
 * literal value (`{ a: 1 }`). Both are distinguished by looking backwards:
 * a type annotation follows an identifier, `)`, `]`, or `?`, at a position
 * where no unmatched `?` is pending.
 */
function typeAnnotationFollows(s: Scanner): boolean {
  // Checked regardless of paren depth: an object literal nested inside an
  // array or a call argument is still an object literal, and `{ lat: 30.2 }`
  // must not lose its values.
  if (insideObjectLiteral(s)) return false;
  if (hasPendingTernary(s)) return false;
  // `}` covers a destructured parameter: `function f({ a }: Options)`.
  return /[A-Za-z0-9_$)\]}]/.test(s.lastSignificant);
}

/**
 * Walk back over the emitted output to find an unmatched `?`.
 *
 * Cheap and bounded: it stops at the first statement boundary, so the scan is
 * over the current expression rather than the whole file.
 */
function hasPendingTernary(s: Scanner): boolean {
  let depth = 0;
  for (let k = s.out.length - 1; k >= 0 && k > s.out.length - 400; k--) {
    const chunk = s.out[k]!;
    for (let m = chunk.length - 1; m >= 0; m--) {
      const c = chunk[m]!;
      if (c === ';' || c === '{' || c === '}') return false;
      if (c === ')' || c === ']') depth++;
      else if (c === '(' || c === '[') {
        if (depth === 0) return false;
        depth--;
      } else if (c === ':' && depth === 0) return false;
      else if (c === '?' && depth === 0) {
        // `?.` and `??` are not ternaries.
        const next = chunk[m + 1] ?? '';
        if (next !== '.' && next !== '?') return true;
      }
    }
  }
  return false;
}

/** True when the innermost `{` opened an object literal rather than a block. */
function insideObjectLiteral(s: Scanner): boolean {
  let depth = 0;
  for (let k = s.out.length - 1; k >= 0 && k > s.out.length - 600; k--) {
    const chunk = s.out[k]!;
    for (let m = chunk.length - 1; m >= 0; m--) {
      const c = chunk[m]!;
      if (c === '}') depth++;
      else if (c === '{') {
        if (depth === 0) {
          // An object literal's `{` follows an operator; a block's follows
          // `)`, `else`, or a statement boundary.
          const before = previousSignificant(s, k, m);
          return before === '' || '=(,[:?&|!+*'.includes(before);
        }
        depth--;
      }
    }
  }
  return false;
}

function previousSignificant(s: Scanner, chunkIndex: number, offset: number): string {
  for (let k = chunkIndex; k >= 0; k--) {
    const chunk = s.out[k]!;
    const from = k === chunkIndex ? offset - 1 : chunk.length - 1;
    for (let m = from; m >= 0; m--) {
      const c = chunk[m]!;
      if (!/\s/.test(c)) return c;
    }
  }
  return '';
}

function isPostfixPosition(s: Scanner): boolean {
  if (!/[A-Za-z0-9_$)\]]/.test(s.lastSignificant)) return false;
  const next = peekChar(s, s.i + 1);
  // `x!` is only an assertion when something can follow a value.
  return '.,;)]}=:?'.includes(next) || next === '' || next === '\n';
}

function optionalMarkerFollows(s: Scanner): boolean {
  if (!/[A-Za-z0-9_$\]]/.test(s.lastSignificant)) return false;
  const next = peekChar(s, s.i + 1);
  if (next === '.' || next === '?') return false; // `?.` and `??`
  // `name?: T`, `method?(`, `param?,`, `param?)`
  return next === ':' || next === '(' || next === ',' || next === ')';
}

/**
 * Is this `<` the start of a type argument list?
 *
 * Without a type checker, `a < b > (c)` is genuinely ambiguous. The heuristic
 * is the usual one: scan for a balanced `>` over content that contains only
 * characters legal in a type, and require the character after it to be one
 * that can follow type arguments.
 */
function genericsFollow(s: Scanner): boolean {
  // Two shapes qualify. After a value — `new Map<string, number>()`,
  // `identity<string>(x)` — and after an operator, which is the generic arrow
  // form `const f = <T,>(x: T) => x`.
  const afterValue = /[A-Za-z0-9_$>]/.test(s.lastSignificant);
  const afterOperator = '=(,:'.includes(s.lastSignificant);
  if (!afterValue && !afterOperator) return false;

  if (afterValue && s.lastWord && ['return', 'typeof', 'case', 'in', 'of'].includes(s.lastWord)) {
    return false;
  }

  let depth = 0;
  for (let j = s.i; j < s.src.length && j < s.i + 400; j++) {
    const c = s.src[j]!;
    if (c === ';') return false;
    if (c === '<') depth++;
    else if (c === '>') {
      depth--;
      if (depth === 0) {
        const after = peekChar(s, j + 1);
        // A generic arrow's type parameters are always followed by `(`.
        if (afterOperator && !afterValue) return after === '(';
        return '(,;)]}=>:'.includes(after) || after === '' || after === '`';
      }
    } else if (!/[A-Za-z0-9_$\s,.[\]{}|&'"()=>:?+-]/.test(c)) {
      return false;
    }
  }
  return false;
}

// ----------------------------------------------------------------- skipping

function skipToStatementEnd(s: Scanner): void {
  let depth = 0;
  while (s.i < s.src.length) {
    const c = s.src[s.i]!;
    if (c === '"' || c === "'" || c === '`') {
      s.i = skipStringFrom(s.src, s.i);
      continue;
    }
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      depth--;
      if (depth < 0) return;
    } else if ((c === ';' || c === '\n') && depth === 0) {
      s.i++;
      if (c === '\n') s.out.push('\n');
      s.lastSignificant = ';';
      s.lastWord = '';
      return;
    }
    s.i++;
  }
}

/** Erase `interface X { ... }` and friends, braces included. */
function skipDeclaration(s: Scanner): void {
  while (s.i < s.src.length && s.src[s.i] !== '{' && s.src[s.i] !== ';' && s.src[s.i] !== '\n') s.i++;
  if (s.src[s.i] === '{') {
    skipBalancedRaw(s, '{', '}');
  } else {
    s.i++;
  }
  s.lastSignificant = ';';
  s.lastWord = '';
}

function skipBalanced(s: Scanner, open: string, close: string): void {
  skipBalancedRaw(s, open, close);
}

function skipBalancedRaw(s: Scanner, open: string, close: string): void {
  let depth = 0;
  while (s.i < s.src.length) {
    const c = s.src[s.i]!;
    if (c === '"' || c === "'" || c === '`') {
      s.i = skipStringFrom(s.src, s.i);
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      s.i++;
      if (depth === 0) return;
      continue;
    }
    s.i++;
  }
}

type TypeContext = 'annotation' | 'return' | 'expression' | 'heritage';

/**
 * Consume a type expression.
 *
 * Termination is the whole difficulty, and it is handled by an allowlist
 * rather than a denylist. At nesting depth zero only the characters that can
 * legally continue a type — `| & . ? :` and the brackets — are consumed;
 * everything else ends it. A denylist gets `x as number + 1` wrong, swallowing
 * the `+ 1` along with the type.
 *
 * Two shapes still need judgement:
 *
 *   `{`   continues the type when it opens an object type, and ends it when it
 *         opens a function body. Decided by what precedes it: a type may begin
 *         after `< ( [ | & , : =>` or a type operator, and not after a name.
 *
 *   `=>`  continues the type in `let f: (a: number) => void`, and ends it in
 *         `const f = (a: number): void => {}`. In return-type position the
 *         arrow belongs to the function unless the type so far ended with `)`,
 *         which is the only way a function type can appear there.
 */
function skipType(s: Scanner, context: TypeContext): void {
  let depth = 0;
  let previous = '';
  let previousWord = '';
  let sawSpace = false;

  /**
   * Preserve one space when whitespace was consumed, so `const x: number = 1`
   * does not become `const x= 1`. Cosmetic for most inputs, but it also keeps
   * two identifiers from being glued together.
   */
  const finish = (): void => {
    if (sawSpace) {
      const last = s.out[s.out.length - 1] ?? '';
      if (last.length > 0 && !/\s$/.test(last)) s.out.push(' ');
    }
  };

  while (s.i < s.src.length) {
    const c = s.src[s.i]!;

    if (/\s/.test(c)) {
      sawSpace = true;
      if (c === '\n') s.out.push('\n');
      s.i++;
      continue;
    }

    if (c === '/' && (s.src[s.i + 1] === '/' || s.src[s.i + 1] === '*')) {
      copyComment(s);
      continue;
    }

    if (c === '"' || c === "'" || c === '`') {
      // String literal types: `type Mode = "on" | "off"`.
      s.i = skipStringFrom(s.src, s.i);
      previous = '"';
      sawSpace = false;
      continue;
    }

    if (ID_START.test(c)) {
      previousWord = readWord(s);
      previous = 'w';
      sawSpace = false;
      continue;
    }

    if (c === '(' || c === '[' || c === '<') {
      depth++;
      previous = c;
      previousWord = '';
      sawSpace = false;
      s.i++;
      continue;
    }

    if (c === ')' || c === ']' || c === '>') {
      if (depth === 0) {
        finish();
        return; // belongs to the construct that contains this type
      }
      depth--;
      previous = c;
      previousWord = '';
      sawSpace = false;
      s.i++;
      continue;
    }

    if (c === '{') {
      const typeCanStart =
        previous === '' ||
        '<([|&,:='.includes(previous) ||
        TYPE_OPERATORS.has(previousWord);
      if (depth === 0 && (!typeCanStart || context === 'heritage')) {
        finish();
        return; // a function or class body
      }
      depth++;
      previous = c;
      previousWord = '';
      sawSpace = false;
      s.i++;
      continue;
    }

    if (c === '}') {
      if (depth === 0) {
        finish();
        return;
      }
      depth--;
      previous = c;
      previousWord = '';
      sawSpace = false;
      s.i++;
      continue;
    }

    if (depth > 0) {
      // Inside brackets anything goes: nested annotations, defaults, literals.
      previous = c;
      previousWord = '';
      sawSpace = false;
      s.i++;
      continue;
    }

    // ---- depth 0: only genuine type syntax may continue -------------------

    if (c === '=') {
      if (s.src[s.i + 1] !== '>') {
        finish();
        return; // an initialiser
      }
      if (context === 'return' && (previous === 'w' || previous === ']' || previous === '>' || previous === '"')) {
        // `(): T => expr` — the arrow is the function's, not the type's.
        finish();
        return;
      }
      s.i += 2;
      previous = '=';
      previousWord = '';
      sawSpace = false;
      continue;
    }

    if (c === '|' || c === '&' || c === '.' || c === '?' || c === ':') {
      previous = c;
      previousWord = '';
      sawSpace = false;
      s.i++;
      continue;
    }

    // `,` `;` and every operator character end the type.
    finish();
    return;
  }

  finish();
}
