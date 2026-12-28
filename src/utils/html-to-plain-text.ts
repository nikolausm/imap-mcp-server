import { simpleParser } from 'mailparser';

/**
 * Convert an HTML string to plain text through mailparser's public simpleParser
 * API. The HTML is wrapped in a synthetic single-part text/html MIME message
 * whose body is base64-encoded UTF-8, so arbitrary Unicode, line endings and
 * markup are transported to the parser without any escaping or injection
 * concerns. mailparser's own HTML-to-text conversion then produces parsed.text.
 *
 * mailparser bounds its conversion (nesting deeper than 1000 levels is
 * refused) and reports the refusal on the result as `textConversionError`.
 * Only a refused conversion falls back to minimal tag stripping, so callers
 * still get readable text instead of nothing; a legitimately empty conversion
 * (HTML with no visible text, e.g. script/style only) is returned as empty —
 * tag stripping must not turn normally invisible content into delivered text.
 */
export async function htmlToPlainText(html: string): Promise<string> {
  if (!html || !html.trim()) return '';

  const base64 = Buffer.from(html, 'utf-8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  const source = Buffer.from(
    'MIME-Version: 1.0\r\n' +
    'Content-Type: text/html; charset=utf-8\r\n' +
    'Content-Transfer-Encoding: base64\r\n' +
    '\r\n' +
    base64,
    'utf-8',
  );

  const parsed = await simpleParser(source);
  // mailparser distinguishes a refused conversion (textConversionError set:
  // nesting-depth/length limits or a parser failure) from a legitimately
  // empty one. Fall back to tag stripping only when the conversion was
  // refused; an empty result without an error means the HTML has no visible
  // text, which tag stripping would wrongly deliver as plain text.
  if ((parsed as { textConversionError?: Error }).textConversionError) {
    // Conversion refused (e.g. mailparser's nesting-depth limit): fall back to
    // stripping tags. Link URLs and list structure are lost in this path;
    // entity references are decoded.
    return stripTagsFallback(html);
  }
  const text = parsed.text;
  if (typeof text === 'string' && text.trim() !== '') return text;
  return '';
}

const BASIC_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&nbsp;': ' ',
};

function fromCodePointSafe(n: number): string {
  // Out-of-range code points and lone surrogates decode to nothing, consistently
  // with the existing invalid-code-point handling.
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)
    ? String.fromCodePoint(n)
    : '';
}

function decodeBasicEntities(s: string): string {
  // Numeric and named references first, &amp; last, so that e.g. "&amp;lt;"
  // correctly decodes to the literal text "&lt;" rather than "<".
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => fromCodePointSafe(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => fromCodePointSafe(parseInt(dec, 10)))
    .replace(/&(lt|gt|quot|apos|nbsp);/g, (m) => BASIC_ENTITIES[m] ?? m)
    .replace(/&amp;/g, '&');
}

/**
 * Remove HTML tags in linear time. Behaviourally equivalent to replacing
 * /<[^>]*>/g with `replacement`: a '<' starts a tag that ends at the next '>',
 * and an unmatched '<' is kept as literal text. The regex equivalent
 * backtracks quadratically on inputs with many '<' and no '>'.
 */
export function stripHtmlTags(html: string, replacement = ''): string {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      // Unmatched '<': kept as literal text, like the regex leaving it unmatched.
      out += html.slice(lt);
      break;
    }
    out += replacement;
    i = gt + 1;
  }
  return out;
}

function stripTagsFallback(html: string): string {
  // Linear whitespace collapse: upstream's normalizeWhitespace trims lines with
  // an anchored /[ \t]+$/g pattern that is quadratic on the long space runs a
  // tag-stripped deep document produces.
  return decodeBasicEntities(stripHtmlTags(html, ' ')).replace(/\s+/g, ' ').trim();
}
