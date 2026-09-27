/**
 * Markdown images: captions and a truthful `sizes`.
 *
 *   ![Alt text](./images/x.png)                 → <img>
 *   ![Alt text](./images/x.png "Caption text")  → <figure><img><figcaption>
 *
 * Alt describes the image for someone who cannot see it; the caption says
 * something to everyone. They are different sentences, which is why the
 * caption comes from the title rather than duplicating the alt.
 *
 * Both plugins run before Astro's own image handling (user plugins are
 * ordered first), so the image is still resized into a WebP srcset with
 * width/height set — these only add to what Astro emits.
 */

import { defineHastPlugin, defineMdastPlugin } from 'satteri';

/**
 * How wide a post image is actually drawn. Without this Astro emits
 * `sizes="…100vw"`, and a 1× desktop fetches the 1600w file to fill a
 * ~680px column.
 *
 * 42rem ≈ the prose measure (`--measure: 68ch` in app.css) at the body font
 * size; below that the column is the viewport minus the page gutters.
 * Overestimating is harmless, underestimating is blurry — keep it generous.
 */
export const PROSE_IMAGE_SIZES = '(min-width: 46rem) 42rem, calc(100vw - 2rem)';

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const figurePlugin = defineMdastPlugin({
  name: 'site-figure',

  paragraph(node, ctx) {
    const [only] = node.children;
    if (node.children.length !== 1 || only?.type !== 'image' || !only.title) return;

    ctx.replaceNode(node, [
      { type: 'html', value: '<figure>' },
      // A fresh node without the title: the caption is on screen, so a hover
      // tooltip repeating it would be noise.
      { type: 'image', url: only.url, alt: only.alt ?? '' },
      { type: 'html', value: `<figcaption>${escapeHtml(only.title)}</figcaption></figure>` },
    ]);
  },
});

export const imageSizesPlugin = defineHastPlugin({
  name: 'site-image-sizes',
  element: {
    filter: ['img'],
    visit(node, ctx) {
      if (node.properties?.sizes === undefined) ctx.setProperty(node, 'sizes', PROSE_IMAGE_SIZES);
    },
  },
});
