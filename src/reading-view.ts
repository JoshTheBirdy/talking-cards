import type TalkingCards from "./main.ts";
import { BRACE_CLOZE_RE } from "./parser.ts";

/** Elements whose text is never read as a cloze: code, maths. */
const SKIP = "code, pre, .math, .tc-side";
/** A cloze stays within one of these. */
const BLOCK = "p, li, td, th, h1, h2, h3, h4, h5, h6, dd, dt, blockquote, div";

/** Reading view shows `{{c1::answer::hint}}` as just the answer, lightly marked. */
export function registerReadingView(plugin: TalkingCards) {
  plugin.registerMarkdownPostProcessor((el, ctx) => {
    // Ignored folders (templates) keep their braces: they aren't clozes there.
    if (!plugin.settings.braceCloze || plugin.index.isIgnored(ctx.sourcePath)) return;
    if ((ctx.frontmatter as { cards?: unknown } | null | undefined)?.cards === false) return;
    if (el.textContent?.includes("{{")) hideClozeMarkers(el);
  });
}

export function hideClozeMarkers(el: HTMLElement) {
  // Formatting splits a cloze over several text nodes ({{c1::**term**}}), so match on each block's joined text.
  const blocks = new Map<Element, Text[]>();
  const walk = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    const parent = n.parentElement;
    if (!parent) continue;
    const block = parent.closest(BLOCK) ?? el;
    const list = blocks.get(block) ?? [];
    list.push(n);
    blocks.set(block, list);
  }
  for (const nodes of blocks.values()) {
    const skip = nodes.map((n) => !!n.parentElement?.closest(SKIP));
    // Code and maths keep their length, but their own braces don't count.
    const text = nodes.map((n, i) => (skip[i] ? "\u0000".repeat(n.length) : n.data)).join("");
    // Last match first, so earlier offsets stay right.
    for (const m of [...text.matchAll(BRACE_CLOZE_RE)].reverse()) {
      const open = m[1] ? `{{c${m[1]}::`.length : 2;
      const from = m.index + open;
      const to = from + m[2].length;
      replace(nodes, to, m.index + m[0].length, false);
      replace(nodes, from, to, true);
      replace(nodes, m.index, from, false);
    }
  }
}

/** Deletes characters from..to of the joined text, or wraps them as an answer. */
function replace(nodes: Text[], from: number, to: number, mark: boolean) {
  let at = nodes.reduce((n, t) => n + t.length, 0);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    at -= n.length;
    const a = Math.max(0, from - at);
    const b = Math.min(n.length, to - at);
    if (a >= b) continue;
    if (!mark) {
      n.deleteData(a, b - a);
      continue;
    }
    // Wrap in place, keeping `nodes` in step with the split text.
    const rest = b < n.length ? n.splitText(b) : null;
    const mid = a > 0 ? n.splitText(a) : n;
    const span = n.ownerDocument.createElement("span");
    span.className = "tc-cloze-shown";
    mid.replaceWith(span);
    span.appendChild(mid);
    nodes.splice(i, 1, ...(mid === n ? [n] : [n, mid]), ...(rest ? [rest] : []));
  }
}
