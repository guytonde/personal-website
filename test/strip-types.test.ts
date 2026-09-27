import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripTypes, TypeStripError } from '../src/client/demos/strip-types.ts';

/**
 * The contract is narrow: the output must be valid JavaScript with the same
 * runtime behaviour. These tests check both — `new Function` proves it parses,
 * and the behavioural cases prove nothing load-bearing was erased.
 */

const parses = (js: string): void => {
  // eslint-disable-next-line no-new-func
  new Function(js);
};

function strippedRuns(ts: string): string[] {
  const js = stripTypes(ts);
  parses(js);
  const lines: string[] = [];
  const fn = new Function('console', `"use strict";${js}`);
  fn({ log: (...a: unknown[]) => lines.push(a.map(String).join(' ')) });
  return lines;
}

test('erases simple annotations', () => {
  assert.equal(stripTypes('const x: number = 1;').trim(), 'const x = 1;');
  assert.equal(stripTypes('let s: string;').trim(), 'let s;');
});

test('erases function parameter and return types', () => {
  const js = stripTypes('function add(a: number, b: number): number { return a + b; }');
  parses(js);
  assert.match(js, /function add\(a, b\)\s*\{ return a \+ b; \}/);
});

test('keeps the body when a return type precedes a block', () => {
  const out = strippedRuns(`
    function greet(name: string): string { return "hi " + name; }
    console.log(greet("x"));
  `);
  assert.deepEqual(out, ['hi x']);
});

test('erases interfaces and type aliases entirely', () => {
  const out = strippedRuns(`
    interface Fix { readonly t: number; lat: number; }
    type Id = string & { __brand: "Id" };
    const f: Fix = { t: 1, lat: 2 };
    console.log(f.t + f.lat);
  `);
  assert.deepEqual(out, ['3']);
});

test('erases as, satisfies and non-null assertions', () => {
  const out = strippedRuns(`
    const raw = { a: 1 } as Record<string, number>;
    const n = raw.a!;
    const m = { b: 2 } satisfies { b: number };
    console.log(n + m.b);
  `);
  assert.deepEqual(out, ['3']);
});

test('does not mistake a ternary for an annotation', () => {
  const out = strippedRuns(`
    const v = 1 > 0 ? "yes" : "no";
    console.log(v);
  `);
  assert.deepEqual(out, ['yes']);
});

test('does not mistake object literal values for annotations', () => {
  const out = strippedRuns(`
    const o = { a: 1, b: "two", c: { d: 3 } };
    console.log(o.a, o.b, o.c.d);
  `);
  assert.deepEqual(out, ['1 two 3']);
});

test('keeps optional chaining and nullish coalescing', () => {
  const out = strippedRuns(`
    const o: { a?: { b?: number } } = {};
    console.log(o?.a?.b ?? "empty");
  `);
  assert.deepEqual(out, ['empty']);
});

test('erases generic type arguments at call sites', () => {
  const out = strippedRuns(`
    const m = new Map<string, number>();
    m.set("a", 1);
    console.log(m.get("a"));
  `);
  assert.deepEqual(out, ['1']);
});

test('leaves less-than comparisons alone', () => {
  const out = strippedRuns(`
    const a = 1, b = 5;
    console.log(a < b, b > a);
  `);
  assert.deepEqual(out, ['true true']);
});

test('handles generic functions and arrow functions', () => {
  const out = strippedRuns(`
    const first = <T,>(xs: readonly T[]): T | undefined => xs[0];
    console.log(first([7, 8]));
  `);
  assert.deepEqual(out, ['7']);
});

test('handles template literals containing type syntax in holes', () => {
  const out = strippedRuns(`
    const n: number = 3;
    const label: string = \`n is \${(n as number) + 1}\`;
    console.log(label);
  `);
  assert.deepEqual(out, ['n is 4']);
});

test('preserves regular expressions containing colons and angle brackets', () => {
  const out = strippedRuns(`
    const re = /^a:b<c>$/;
    console.log(re.test("a:b<c>"));
  `);
  assert.deepEqual(out, ['true']);
});

test('preserves strings that look like type syntax', () => {
  const out = strippedRuns(`
    const s = "const x: number = 1; interface Foo {}";
    console.log(s.length > 10);
  `);
  assert.deepEqual(out, ['true']);
});

test('erases import type and export type statements', () => {
  const js = stripTypes(`
    import type { Foo } from "./foo";
    export type { Bar } from "./bar";
    const x = 1;
  `);
  parses(js);
  assert.doesNotMatch(js, /import type/);
  assert.doesNotMatch(js, /export type/);
  assert.match(js, /const x = 1/);
});

test('erases class member modifiers and annotations', () => {
  const out = strippedRuns(`
    class Counter {
      private count: number = 0;
      public readonly step: number;
      constructor(step: number) { this.step = step; }
      bump(): number { this.count += this.step; return this.count; }
    }
    const c = new Counter(2);
    c.bump();
    console.log(c.bump());
  `);
  assert.deepEqual(out, ['4']);
});

test('rejects enum with a clear message rather than emitting broken code', () => {
  assert.throws(() => stripTypes('enum Color { Red, Green }'), TypeStripError);
  assert.throws(() => stripTypes('const enum Size { S, M }'), TypeStripError);
});

test('handles the shipped TypeScript demo end to end', async () => {
  const { demos } = await import('../src/config/demos.ts');
  const demo = demos.find((d) => d.id === 'types-ts');
  assert.ok(demo, 'types-ts demo is registered');

  const js = stripTypes(demo.source.code);
  parses(js);
  assert.doesNotMatch(js, /\binterface\b/);
  assert.doesNotMatch(js, /:\s*FamilyId/);

  const lines: string[] = [];
  const fn = new Function('console', `"use strict";${js}`);
  fn({ log: (...a: unknown[]) => lines.push(a.map(String).join(' ')) });

  assert.ok(lines.some((l) => l.startsWith('f/7Q2M9/d/K4T1X/1')), `unexpected output: ${lines[0]}`);
  assert.ok(lines.some((l) => l.includes('110m')), 'closing note is present');
});
