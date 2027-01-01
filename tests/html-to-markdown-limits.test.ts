import { describe, it, expect } from 'vitest';
import {
  exceedsNestingDepth,
  htmlToMarkdown,
  htmlToPlainText,
  MAX_NESTING_DEPTH,
  normalizeWhitespace,
  stripHtmlLinear,
} from '../src/services/html-to-markdown.js';
import { newMessageText } from '../src/utils/reply-quote.js';

const nested = (tag: string, n: number, inner = 'x') => `<${tag}>`.repeat(n) + inner + `</${tag}>`.repeat(n);
const timed = <T>(f: () => T): [T, number] => {
  const t = performance.now();
  const r = f();
  return [r, performance.now() - t];
};

describe('exceedsNestingDepth', () => {
  it('counts only elements the parser actually nests', () => {
    expect(exceedsNestingDepth(nested('div', MAX_NESTING_DEPTH))).toBe(false);
    expect(exceedsNestingDepth(nested('div', MAX_NESTING_DEPTH + 1))).toBe(true);
    // implied end tags, void and self-closed elements never nest
    expect(exceedsNestingDepth('<p>a'.repeat(5000))).toBe(false);
    expect(exceedsNestingDepth('<li>a'.repeat(5000))).toBe(false);
    expect(exceedsNestingDepth('<br><img src=x><hr/>'.repeat(5000))).toBe(false);
    expect(exceedsNestingDepth('<span/>'.repeat(5000))).toBe(false);
    // unclosed formatting elements do nest
    expect(exceedsNestingDepth('<b>'.repeat(MAX_NESTING_DEPTH + 1))).toBe(true);
  });

  it('skips comments, raw-text elements and non-tags', () => {
    expect(exceedsNestingDepth(`<!-- ${'<div>'.repeat(1000)} -->ok`)).toBe(false);
    expect(exceedsNestingDepth(`<style>${'<div>'.repeat(1000)}</style>ok`)).toBe(false);
    expect(exceedsNestingDepth(`<script>${'<div>'.repeat(1000)}</script>ok`)).toBe(false);
    expect(exceedsNestingDepth('a < b <3 < div'.repeat(1000))).toBe(false);
  });

  it('stops many stacks just under the depth limit', () => {
    expect(exceedsNestingDepth(nested('div', MAX_NESTING_DEPTH - 1).repeat(400))).toBe(true);
  });

  it('accepts a realistic layout-table newsletter', () => {
    const cell = '<table><tr><td><div><span><a href="https://x.example/p">Product</a></span></div></td></tr></table>';
    const html = '<html><body>' + `<table><tr><td>${cell.repeat(500)}</td></tr></table>`.repeat(4) + '</body></html>';
    expect(exceedsNestingDepth(html)).toBe(false);
    expect(htmlToMarkdown(html)).toContain('[Product](https://x.example/p)');
  });
});

describe('htmlToMarkdown stays fast on hostile HTML', () => {
  // Before the depth guard, 10k nested <div>s took ~1.4 s and 10k nested tables ~4 s in the
  // DOM parser; 30k did not finish.
  it.each([
    ['nested divs', nested('div', 30000, 'deep text')],
    ['nested tables', '<table><tr><td>'.repeat(20000) + 'deep text' + '</td></tr></table>'.repeat(20000)],
    ['unclosed <b>', '<b>'.repeat(50000) + 'deep text'],
    ['stacks just under the limit', nested('div', MAX_NESTING_DEPTH - 1, 'deep text').repeat(400)],
  ])('%s', (_name, html) => {
    const [md, ms] = timed(() => htmlToMarkdown(html));
    expect(md).toContain('deep text');
    expect(md).not.toMatch(/<\/?(div|table|b)\b/);
    expect(ms).toBeLessThan(1000);
  });
});

describe('stripHtmlLinear', () => {
  it('drops style/script/head and comments, keeps text and line breaks', () => {
    const out = stripHtmlLinear('<head><title>T</title></head><style>.a{}</style><!-- c --><p>Hello &amp; bye</p><script>x()</script>next<br>line');
    expect(out).not.toMatch(/\.a\{\}|x\(\)|\bT\b| c /);
    expect(normalizeWhitespace(out)).toBe('Hello & bye\n\nnext\nline');
  });

  it('is linear on unclosed raw-text openers', () => {
    const [, ms] = timed(() => stripHtmlLinear('<style>'.repeat(50000)));
    expect(ms).toBeLessThan(1000);
  });
});

describe('normalizeWhitespace', () => {
  it('keeps the old behaviour', () => {
    expect(normalizeWhitespace('a  \n\n\n\n b \t\n\u200bc\u00a0d  ')).toBe('a\n\n b\nc d');
  });

  it('is linear on long runs of spaces (was quadratic: 40k spaces ~5 s)', () => {
    const [out, ms] = timed(() => normalizeWhitespace('a' + ' '.repeat(300000) + 'b\n' + '\t'.repeat(300000)));
    expect(out.startsWith('a ')).toBe(true);
    expect(out.endsWith('b')).toBe(true);
    expect(ms).toBeLessThan(1000);
  });
});

describe('htmlToPlainText', () => {
  it('does not escape Markdown characters in text/plain output', () => {
    const html = '<p>See my_file.pdf, 2 * 3 = 6, [x](y) and #1</p>';
    expect(htmlToPlainText(html)).toBe('See my_file.pdf, 2 * 3 = 6, [x](y) and #1');
    expect(htmlToMarkdown(html)).toContain('my\\_file.pdf');
  });

  it('is used for the new text of reply drafts', () => {
    expect(newMessageText('<p>Attached: report_2026.pdf</p>', '')).toBe('Attached: report_2026.pdf');
  });

  it('has the same depth guard', () => {
    const [txt, ms] = timed(() => htmlToPlainText(nested('div', 30000, 'a_b')));
    expect(txt).toBe('a_b');
    expect(ms).toBeLessThan(1000);
  });
});
