/**
 * Reading time from raw Markdown.
 *
 * Computed here rather than in a remark plugin so index pages and post pages
 * use the same number. Plugin-injected frontmatter is only reliably available
 * after a render, which list views do not do.
 *
 * Prose and code are measured separately. A 200-line listing is not 200 words
 * of reading, and counting it as such is why most technical blogs claim
 * "23 min read" for something you finish in six.
 */

const WORDS_PER_MINUTE = 225;
const SECONDS_PER_CODE_LINE = 1.5;

const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm;
const INDENTED_CODE = /^(?: {4}|\t)[^\n]*$/gm;
const INLINE_CODE = /`[^`\n]+`/g;
const HTML_TAG = /<\/?[a-zA-Z][^>]*>/g;
const LINK_URL = /\]\([^)]*\)/g;
const IMAGE = /!\[[^\]]*\]\([^)]*\)/g;
// An equation is read as a unit, not token by token of its TeX source.
const DISPLAY_MATH = /\$\$[\s\S]*?\$\$/g;
const INLINE_MATH = /(?<!\\)\$[^$\n]+?(?<!\\)\$/g;
const MARKUP =/[#>*_~[\]|-]/g;

export interface ReadingTime {
  readonly minutes: number;
  readonly words: number;
  readonly codeLines: number;
}

export function readingTime(markdown: string): ReadingTime {
  let codeLines = 0;

  const prose = markdown
    .replace(FENCED_CODE, (block) => {
      codeLines += block.split('\n').length - 2;
      return ' ';
    })
    .replace(INDENTED_CODE, () => {
      codeLines += 1;
      return ' ';
    })
    .replace(DISPLAY_MATH, () => {
      codeLines += 2;
      return ' ';
    })
    .replace(INLINE_MATH, ' word ')
    .replace(IMAGE, ' ')
    .replace(INLINE_CODE, ' word ')
    .replace(HTML_TAG, ' ')
    .replace(LINK_URL, '] ')
    .replace(MARKUP, ' ');

  const words = prose.split(/\s+/).filter(Boolean).length;
  const minutes = words / WORDS_PER_MINUTE + (codeLines * SECONDS_PER_CODE_LINE) / 60;

  return { minutes: Math.max(1, Math.round(minutes)), words, codeLines };
}
