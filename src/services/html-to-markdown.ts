// HTML -> Markdown conversion for email bodies.
//
// Why this exists: imap_get_email used to return the raw text/html part, which for a single
// marketing mail can be ~119k characters of <style>/markup/tracking. That crossed the MCP->LLM
// boundary and blew the token budget. This module turns the HTML into compact Markdown so the
// raw HTML never leaves the server.
//
// Turndown (+ gfm plugin) does the heavy lifting; the custom rules below tune it for email:
//   - strip <style>/<script>/<head>/<title>/<noscript>
//   - drop hidden / preheader nodes (display:none, max-height:0, font-size:0, opacity:0, ...)
//   - render <img> as its alt text only (e.g. Amazon product names live in alt), drop the image
//   - shorten tracking URLs and drop empty/mailto-duplicate anchors
//   - collapse invisible spacer chars and blank-line runs
//
// Rule precedence note: Turndown's addRule() *prepends* (so user rules win over the built-in
// CommonMark rules), but remove() appends to a separate list that is only consulted AFTER the
// main rule array. A <p style="display:none"> therefore matches the built-in paragraph rule
// before any remove()-registered filter, so hidden-stripping MUST go through addRule(), not
// remove(). Verified empirically (turndown 7.2.x).

import TurndownService from 'turndown';
import gfmPlugin from 'turndown-plugin-gfm';

// Use ONLY the strikethrough plugin, not the full gfm bundle. The gfm `tables` plugin registers
// a turndownService.keep() for any table without a <th> heading row (lib line ~132), i.e. it
// emits the raw HTML for that table. Marketing emails are built almost entirely from nested
// LAYOUT tables (no heading row), so the full gfm bundle would leak raw HTML for the typical
// email. We instead flatten tables to plain blocks (see the table rules below).
const { strikethrough } = gfmPlugin;

// zero-width / invisible / formatting chars used as preheader spacers in marketing mail
// (mirrors _INVISIBLE in _Tools/scripts/mail-body-clean.py; incl. U+00AD soft hyphen, U+034F).
// Written as ASCII \u escapes on purpose: some of these (e.g. U+2028) are line terminators and
// would break a regex literal written with the raw characters.
const INVISIBLE_CODE_POINTS = [
  0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e,
  0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029,
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
  0x2060, 0x2061, 0x2062, 0x2063, 0x2064,
  0x2066, 0x2067, 0x2068, 0x2069, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f,
  0xfeff,
];
const INVISIBLE = new RegExp(
  '[' + INVISIBLE_CODE_POINTS.map((c) => '\\u' + c.toString(16).padStart(4, '0')).join('') + ']',
  'g',
);
const NBSP = /\u00a0/g;

function isHidden(node: any): boolean {
  if (!node || typeof node.getAttribute !== 'function') return false;
  const style = (node.getAttribute('style') || '').replace(/\s+/g, '').toLowerCase();
  if (!style) return false;
  if (/display:none|visibility:hidden|(?:max-height|opacity):0(?![.\d])/.test(style)) return true;
  if (!/(?:font-size|line-height):0(?![.\d])/.test(style)) return false;
  // MJML and inline-block layouts zero the wrapper to remove gaps and size the text again inside.
  return !Array.from(node.querySelectorAll('[style]') as Iterable<any>).some((child) =>
    /font-size:\s*(?!0(?![.\d]))[.\d]/i.test(child.getAttribute('style')),
  );
}

function buildService(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
  });

  td.use(strikethrough);

  // Tags whose content is never readable body text.
  td.remove(['style', 'script', 'head', 'title', 'noscript']);

  // Flatten tables to plain blocks. Email tables are overwhelmingly layout scaffolding; rendering
  // them as a GFM grid is noise, and (see import note) the gfm tables plugin would keep them as
  // raw HTML. table/thead/tbody/tfoot/tr are transparent (emit their content); each cell becomes
  // its own block so cell text never glues together. addRule prepends, so these win over both the
  // built-in handling and any plugin rule.
  td.addRule('flattenTableContainers', {
    filter: ['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup', 'col', 'caption'],
    replacement: (content: string) => content,
  });
  td.addRule('flattenTableCell', {
    filter: ['th', 'td'],
    replacement: (content: string) => {
      const t = content.trim();
      return t ? t + '\n\n' : '';
    },
  });

  // Hidden / preheader subtrees. Must be addRule (prepends -> precedence) so it preempts the
  // built-in paragraph/div handling. replacement returns '' to discard the rendered subtree.
  td.addRule('stripHidden', {
    filter: (node: any) => isHidden(node),
    replacement: () => '',
  });

  // Images: keep only the alt text (product names, captions); drop the <img> itself.
  td.addRule('imgAlt', {
    filter: 'img',
    replacement: (_content: string, node: any) => {
      const alt = (node.getAttribute('alt') || '').trim();
      return alt || '';
    },
  });

  // Links: shorten tracking URLs, drop empty/mailto-duplicate anchors.
  td.addRule('shortLink', {
    filter: (node: any) => node.nodeName === 'A' && !!node.getAttribute('href'),
    replacement: (content: string, node: any) => {
      const text = content.trim();
      if (!text) return '';
      let href = (node.getAttribute('href') || '').trim();
      if (!href || href.startsWith('mailto:')) return text;
      if (href.length > 100) href = href.split(/[?#]/)[0]; // drop query/fragment (almost always tracking)
      if (!href || href === text) return text;
      return `[${text}](${href})`;
    },
  });

  return td;
}

// Module singletons: rules are static, the services are stateless across conversions.
const service = buildService();

// For text/plain parts we write ourselves (reply/forward drafts): same rules, but no Markdown
// escaping, so `my_file.pdf` and `2 * 3` stay literal instead of becoming `my\_file.pdf`.
const plainService = buildService();
plainService.escape = (text: string) => text;

/**
 * Deepest element nesting the HTML parser would build, estimated in one linear pass.
 *
 * Why: the DOM parser behind Turndown takes time quadratic in nesting depth (10k nested
 * <div>s ~1.4 s, 10k nested tables ~4 s, 30k did not finish), and imap_get_email converts
 * untrusted mail by default, so one crafted message could block the server. Real mail, even
 * heavy layout-table newsletters, stays far below MAX_NESTING_DEPTH.
 *
 * Elements that never nest (void elements, self-closed tags) and elements whose end tag is
 * implied (p, li, td, ...) are not counted, so unclosed <p> runs do not trip the limit. Raw-text
 * elements (script, style, ...) and comments are skipped. Returns true as soon as `limit` or
 * MAX_NESTING_WORK is exceeded.
 */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source',
  'track', 'wbr', 'keygen', 'frame', 'basefont', 'bgsound', 'command', 'image',
]);
const IMPLIED_END = new Set([
  'p', 'li', 'dt', 'dd', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot', 'option', 'optgroup',
  'colgroup', 'caption', 'rt', 'rp', 'rb', 'rtc', 'html', 'head', 'body',
]);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);

export const MAX_NESTING_DEPTH = 256;
/**
 * Upper bound for the sum of the nesting depth at every counted opening tag, i.e. roughly the
 * parser's work. Stops many stacks just under MAX_NESTING_DEPTH in one body (400 stacks of 255
 * nested divs took ~2 s). A heavy real newsletter (a few thousand elements, depth 20-40) stays
 * around 10^5.
 */
export const MAX_NESTING_WORK = 2_000_000;

export function exceedsNestingDepth(html: string, limit: number = MAX_NESTING_DEPTH): boolean {
  const lower = html.toLowerCase();
  const n = lower.length;
  let depth = 0;
  let work = 0;
  let i = lower.indexOf('<');
  while (i !== -1 && i < n - 1) {
    const next = lower.charCodeAt(i + 1);
    if (lower.startsWith('<!--', i)) {
      const end = lower.indexOf('-->', i + 4);
      if (end === -1) return false;
      i = lower.indexOf('<', end + 3);
      continue;
    }
    if (next === 0x21 /* ! */ || next === 0x3f /* ? */) {
      const end = lower.indexOf('>', i + 2);
      if (end === -1) return false;
      i = lower.indexOf('<', end + 1);
      continue;
    }
    const closing = next === 0x2f; /* / */
    let j = closing ? i + 2 : i + 1;
    const nameStart = j;
    while (j < n) {
      const c = lower.charCodeAt(j);
      const isNameChar = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x3a;
      if (!isNameChar) break;
      j++;
    }
    const first = lower.charCodeAt(nameStart);
    if (j === nameStart || !(first >= 0x61 && first <= 0x7a)) {
      // Not a tag ("<" in text, "< b", "<3"): the parser treats it as text.
      i = lower.indexOf('<', i + 1);
      continue;
    }
    const name = lower.slice(nameStart, j);
    const end = lower.indexOf('>', j);
    if (end === -1) return false; // unterminated tag: nothing after it becomes an element
    if (closing) {
      if (!VOID_ELEMENTS.has(name) && !IMPLIED_END.has(name) && depth > 0) depth--;
      i = lower.indexOf('<', end + 1);
      continue;
    }
    const selfClosed = lower.charCodeAt(end - 1) === 0x2f;
    if (RAW_TEXT.has(name)) {
      if (name === 'plaintext') return false;
      const close = lower.indexOf('</' + name, end + 1);
      if (close === -1) return false;
      i = lower.indexOf('<', close + 2);
      continue;
    }
    if (!selfClosed && !VOID_ELEMENTS.has(name) && !IMPLIED_END.has(name)) {
      depth++;
      work += depth;
      if (depth > limit || work > MAX_NESTING_WORK) return true;
    }
    i = lower.indexOf('<', end + 1);
  }
  return false;
}

const BLOCK_END = /<\/?(?:p|div|br|tr|li|h[1-6]|table|blockquote|section|article|header|footer|ul|ol)\b[^>]*>/gi;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/**
 * Linear-time fallback for HTML the DOM parser must not see (too deeply nested) or that it
 * failed on: drops script/style/head/title/noscript blocks and comments, turns block tags
 * into line breaks, strips the remaining tags and decodes the common entities.
 */
export function stripHtmlLinear(html: string): string {
  const lower = html.toLowerCase();
  let out = '';
  let pos = 0;
  let i = lower.indexOf('<');
  while (i !== -1) {
    let skipTo = -1;
    if (lower.startsWith('<!--', i)) {
      const end = lower.indexOf('-->', i + 4);
      skipTo = end === -1 ? lower.length : end + 3;
    } else {
      const m = /^<(script|style|head|title|noscript)\b/.exec(lower.slice(i, i + 12));
      if (m) {
        const close = lower.indexOf('</' + m[1], i + 1);
        if (close === -1) {
          skipTo = lower.length;
        } else {
          const gt = lower.indexOf('>', close);
          skipTo = gt === -1 ? lower.length : gt + 1;
        }
      }
    }
    if (skipTo !== -1) {
      out += html.slice(pos, i) + '\n';
      pos = skipTo;
      i = lower.indexOf('<', skipTo);
    } else {
      i = lower.indexOf('<', i + 1);
    }
  }
  out += html.slice(pos);
  return out
    .replace(BLOCK_END, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (_m, e: string) => ENTITIES[e.toLowerCase()] ?? _m);
}

function convert(td: TurndownService, html: string | null | undefined): string {
  if (!html || !html.trim()) return '';
  if (exceedsNestingDepth(html)) return normalizeWhitespace(stripHtmlLinear(html));
  let md: string;
  try {
    md = td.turndown(html);
  } catch {
    // Defensive fallback: strip tags so a converter bug never blanks the body entirely.
    md = stripHtmlLinear(html);
  }
  return normalizeWhitespace(md);
}

/**
 * Convert an HTML email body to compact Markdown.
 * Returns '' for empty/whitespace-only input. Never throws on conversion failure: on error, or
 * for HTML nested deeper than MAX_NESTING_DEPTH, it falls back to a linear tag-strip so the
 * caller always gets readable text in bounded time.
 */
export function htmlToMarkdown(html: string | null | undefined): string {
  return convert(service, html);
}

/**
 * Like htmlToMarkdown, but without Markdown escaping: for text/plain parts of messages we
 * compose (reply/forward drafts), where `my_file.pdf` must not become `my\_file.pdf`.
 */
export function htmlToPlainText(html: string | null | undefined): string {
  return convert(plainService, html);
}

/** Drop trailing spaces/tabs of one line, in linear time. */
function trimLineEnd(line: string): string {
  let end = line.length;
  while (end > 0) {
    const c = line.charCodeAt(end - 1);
    if (c !== 0x20 && c !== 0x09) break;
    end--;
  }
  return end === line.length ? line : line.slice(0, end);
}

/**
 * Collapse invisible spacer chars, NBSP, and excess blank lines; trim each line's end.
 *
 * Linear time on purpose: the earlier `/[ \t]+\n/` and `/[ \t]+$/` regexes re-scanned a run of
 * spaces from every start position, so a body with a long run of spaces not followed by a
 * newline (40k spaces ~5 s, 200k ~2 min) blocked the server.
 */
export function normalizeWhitespace(text: string): string {
  const t = text.replace(INVISIBLE, '').replace(NBSP, ' ');
  return t
    .split('\n')
    .map(trimLineEnd)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
