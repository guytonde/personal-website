---
title: A performance budget is only real if it fails the build
summary: Lighthouse scores decay silently. A byte limit that exits non-zero does not. Here is the check this site runs, and the reasoning behind each number.
published: 2026-08-14
tags: [performance, tooling, web]
---

Every slow site was once a fast site. Nobody makes a page heavy on purpose; it happens one
reasonable-looking dependency at a time, over eighteen months, with no single commit you could
point at as the mistake.

The usual countermeasure is measurement: run Lighthouse, look at the number, feel bad. This does
not work, and the reason it does not work is boring. Measurement produces information, and
information decays. A score in a dashboard nobody opens is not a constraint.

A constraint is something that stops you.

## The check

This site's build measures the Brotli-compressed size of every HTML document it emits, plus the
CSS and JavaScript each one references, and exits non-zero when a route exceeds its budget.

```
route            html      css       js    status
/                 4.1K     6.2K      0B    ok
/about            3.4K     6.2K      0B    ok
/blog             3.9K     6.2K      0B    ok
/projects/vault   5.8K     6.2K    3.1K    ok
```

That is the entire mechanism. There is no dashboard and no trend line. If a change pushes a
route over its limit, the build fails and the pull request goes red.

The useful property is not the precision — it is that raising a limit requires editing a file
called `site.ts` under a comment explaining what the number is for. That edit shows up in review.
"We made the home page 40% heavier" stops being an emergent property of the codebase and becomes
a decision somebody made on purpose.

## Where the numbers come from

Budgets copied from a blog post are worthless. Here is the derivation for each one.

**HTML: 14 KB compressed.** TCP slow start gives you an initial congestion window of about ten
segments. Ten segments is roughly 14 KB. An HTML document that fits inside it arrives in one
round trip — the difference between a 60 ms first byte and a 180 ms one on a connection with any
real latency. Above 14 KB you are paying an extra RTT before the browser has seen your
stylesheet link.

**CSS: 10 KB compressed.** One stylesheet, shared by every page, `immutable` cached. This is
generous for hand-written CSS; it exists to catch the day somebody adds a utility framework.

**JavaScript: 8 KB compressed on first paint.** Most pages here ship zero. The budget is not a
target to grow into — it is the ceiling for the interactive pages, and the home page's budget is
separately enforced at zero external scripts.

**LCP under 1.0 s at p75, FCP under 0.8 s.** These follow from the above rather than being
independent goals. Static HTML from a CDN edge, one render-blocking stylesheet, no web fonts, and
no layout-shifting late content — there is nothing left to be slow. If LCP regresses, something
structural changed, which is exactly when you want to know.

**TBT under 50 ms, CLS under 0.02.** Zero JavaScript on most routes makes TBT trivially fine. CLS
is handled in CSS: `scrollbar-gutter: stable`, explicit dimensions on images, `clamp()` for
type scaling instead of breakpoint jumps, and no content that arrives after first paint.

## What a budget does not do

It does not make anything fast. It stops things from getting slower, which is a different and
much more maintainable goal. The speed came from decisions made earlier — static generation,
system fonts, one stylesheet, no framework runtime in the browser.

It also cannot see everything that matters. A budget measures bytes, not the cost of executing
them; 8 KB of parser-blocking script that triggers layout thrash is worse than 30 KB that does
not. And it says nothing about server response time, which on a static site at the edge is
somebody else's problem, and on anything dynamic is usually the whole problem.

So it is a floor, not a ceiling on your attention. But it is a floor that holds, and almost
nothing else in frontend performance work does.

## The part that actually generalises

Turn the property you care about into something that fails loudly, as close to the moment of
change as possible.

This is not a performance insight. It is the same reason you have types, and tests, and a linter.
Performance just tends to get left out of that list, treated as a thing you audit occasionally
rather than a thing you assert continuously — and then everyone is surprised when it behaves
exactly like every other unasserted property.
