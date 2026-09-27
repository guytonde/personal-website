/**
 * LaTeX → MathML, at build time.
 *
 * Browsers render MathML natively (Chromium 109+, Firefox, Safari), so a post
 * with equations ships no KaTeX runtime, no 25 KB of KaTeX CSS and no math web
 * fonts. The reader downloads markup; the OS math font draws it. Screen readers
 * speak MathML directly, which rendered-HTML math (KaTeX's default) cannot offer.
 *
 * Syntax, all standard:
 *   inline   $e^{i\pi} + 1 = 0$
 *   display  $$ … $$  on their own lines
 *   fenced   ```math   (what GitHub renders too)
 *   literal  \$ for a dollar sign in prose
 *
 * A LaTeX error fails the build with the file and line. The alternative —
 * temml's inline red error box — is a broken equation shipped to production.
 *
 * Layout CSS lives in src/styles/math.css and is linked only by posts whose
 * HTML contains <math>. See src/pages/blog/[...slug].astro.
 */

import { defineMdastPlugin, type MdastVisitorContext } from 'satteri';
import temml from 'temml';

interface Located {
  readonly value: string;
  readonly position?: { readonly start: { readonly line: number } } | undefined;
}

function render(tex: string, display: boolean, node: Located, ctx: MdastVisitorContext): string {
  try {
    return temml.renderToString(tex, {
      displayMode: display,
      throwOnError: true,
      // Allow inline expressions to line-break at relations and operators on
      // narrow screens, the way TeX does, rather than overflowing the column.
      wrap: display ? 'none' : 'tex',
      // \href and \includegraphics stay off: a post should not be able to put
      // arbitrary URLs inside an equation.
      trust: false,
    });
  } catch (error) {
    const file = ctx.fileURL ? decodeURIComponent(ctx.fileURL.pathname) : '<markdown>';
    const line = node.position?.start.line ?? '?';
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`LaTeX error in ${file}:${line}\n  ${tex.trim()}\n  ${reason}`);
  }
}

/** Display math scrolls sideways inside its own box instead of widening the page. */
const displayBlock = (mathml: string): string => `<div class="math-display">${mathml}</div>`;

export const mathPlugin = defineMdastPlugin({
  name: 'site-math',

  inlineMath(node, ctx) {
    ctx.replaceNode(node, { type: 'html', value: render(node.value, false, node, ctx) });
  },

  math(node, ctx) {
    ctx.replaceNode(node, { type: 'html', value: displayBlock(render(node.value, true, node, ctx)) });
  },

  code(node, ctx) {
    if (node.lang !== 'math') return;
    ctx.replaceNode(node, { type: 'html', value: displayBlock(render(node.value, true, node, ctx)) });
  },
});
