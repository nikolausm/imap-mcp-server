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
 * A refused conversion raises an explicit error instead of falling back to
 * tag stripping: a tag-stripping fallback cannot distinguish visible text
 * from normally invisible script/style content and would deliver the latter
 * as plain text. A legitimately empty conversion (HTML with no visible
 * text, e.g. script/style only) returns an empty string.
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
  // empty one. Refused conversions surface an explicit error; returning
  // best-effort text here would require a tag-stripping fallback that cannot
  // tell visible text from invisible script/style content.
  const conversionError = (parsed as { textConversionError?: Error }).textConversionError;
  if (conversionError) {
    throw new Error(`HTML to plain-text conversion refused: ${conversionError.message}`);
  }
  const text = parsed.text;
  if (typeof text === 'string' && text.trim() !== '') return text;
  return '';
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
