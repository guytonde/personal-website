---
title: Rendering reference
summary: Every piece of Markdown this blog supports, rendered — math, code, images, tables and footnotes. A draft, kept as a regression page and a syntax cheat sheet.
published: 2026-09-22
tags: [meta]
draft: true
---

This post is a draft on purpose: it is built and reachable at its URL, but never listed, indexed
or put in the feed. Open it after changing anything in the Markdown pipeline and check that
nothing below has broken.

## Math

Inline math sits in the line: the identity $e^{i\pi} + 1 = 0$, a fraction $\tfrac{n(n+1)}{2}$,
or a bound like $O(n \log \log n)$ for the sieve. Dollar signs in prose need a backslash —
this costs \$5, not five variables.

Display math goes between `$$` on their own lines:

$$
\pi(x) \sim \frac{x}{\ln x} \qquad \text{as } x \to \infty
$$

Multi-line derivations use `aligned`:

$$
\begin{aligned}
  \operatorname{HKDF}(k, s, i) &= \operatorname{Expand}\bigl(\operatorname{Extract}(s, k),\, i\bigr) \\
  c &= \operatorname{AES\text{-}GCM}_{K}(p;\ n, a)
\end{aligned}
$$

A fenced block tagged `math` works too, which is also what GitHub renders:

```math
\mathbf{A} = \begin{pmatrix} a_{11} & a_{12} \\ a_{21} & a_{22} \end{pmatrix}, \quad
\det \mathbf{A} = a_{11}a_{22} - a_{12}a_{21}
```

A wide equation scrolls inside its own box rather than widening the page:

$$
\sum_{k=0}^{n} \binom{n}{k} x^{k} y^{n-k} = (x+y)^n = x^n + n x^{n-1} y + \binom{n}{2} x^{n-2} y^2 + \binom{n}{3} x^{n-3} y^3 + \cdots + y^n
$$

## Code

Inline code like `crypto.subtle.deriveBits()` gets a subtle frame. Fenced blocks are
highlighted at build time, in both themes, with no JavaScript:

```ts
export async function deriveKey(secret: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('vault/v1') },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
```

```c
static uint32_t count_primes(uint32_t n) {
    uint8_t *composite = calloc(n + 1, 1);
    uint32_t count = 0;
    for (uint32_t i = 2; i <= n; i++) {
        if (composite[i]) continue;
        count++;
        for (uint64_t j = (uint64_t)i * i; j <= n; j += i) composite[j] = 1;
    }
    free(composite);
    return count;
}
```

```python
def leading_zero_bits(digest: bytes) -> int:
    bits = 0
    for byte in digest:
        if byte == 0:
            bits += 8
            continue
        return bits + (8 - byte.bit_length())
    return bits
```

```diff
- "compatibility_flags": ["nodejs_compat"],
+ "compatibility_flags": [],
```

```sh
npx wrangler d1 migrations apply site-db --local
```

A long line scrolls horizontally instead of wrapping, so the indentation stays readable:

```js
const policy = ["default-src 'none'", "script-src 'self' 'sha256-…'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'"].join('; ');
```

Unlabelled blocks render as plain monospace:

```
no language tag here
```

## Images

Put images in `src/content/blog/images/` and reference them relatively. The build resizes them
into a WebP `srcset`, and sets `width` and `height` so nothing shifts while they load. The alt
text is required reading for screen readers; the quoted title becomes a visible caption.

![Bar chart with eight bars of increasing then varying height](./images/sample-figure.png "A figure with a caption, taken from the image's title.")

An image without a title has no caption:

![The same bar chart, uncaptioned](./images/sample-figure.png)

## Everything else

> A blockquote, for when somebody else said it better.

| Budget | Limit | Actual |
| --- | ---: | ---: |
| HTML | 14 KB | 2.2 KB |
| CSS | 10 KB | 3.9 KB |

1. An ordered list
2. with a nested one:
   - item
   - item

- [x] a done task
- [ ] an open one

A footnote reference.[^1] ~~Strikethrough~~ and **bold** and _emphasis_.

[^1]: Footnotes are collected at the end of the post, with a link back.
