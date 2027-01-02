import { describe, it, expect } from 'vitest';
import { htmlToPlainText, stripHtmlTags } from '../src/utils/html-to-plain-text.js';

/**
 * Coverage for the shared HTML-to-plain-text helper and its linear tag
 * stripping. Tag-stripping equivalence is asserted against the regex it
 * replaces (/<[^>]*>/g) on ordinary, malformed and pathological inputs —
 * behaviour equivalence, not wall-clock timing.
 */

describe('stripHtmlTags', () => {
  const inputs = [
    '<p>Hello <b>world</b></p>',
    'plain text without tags',
    'a < b and c > d',
    '<div><p>unclosed text',
    '<<<>>>',
    '<>',
    '<a href="x">link</a> tail <unclosed',
    '<div class="a>b">attr with bracket</div>',
    'text <tag attr="v">more</tag> end',
    '<'.repeat(1000),
    '<a href="'.repeat(2000) + 'x',
  ];

  for (const input of inputs) {
    it(`matches the replaced regex on ${JSON.stringify(input.slice(0, 40))}${input.length > 40 ? '…' : ''}`, () => {
      expect(stripHtmlTags(input)).toBe(input.replace(/<[^>]*>/g, ''));
      expect(stripHtmlTags(input, ' ')).toBe(input.replace(/<[^>]*>/g, ' '));
    });
  }
});

describe('htmlToPlainText', () => {
  it('preserves literal special characters without markdown escaping', async () => {
    const out = await htmlToPlainText('<p>File my_file.pdf, path C:\\Users\\name, mail john_doe@example.com, 2 * 3 = 6</p>');
    expect(out).toContain('my_file.pdf');
    expect(out).toContain('C:\\Users\\name');
    expect(out).toContain('john_doe@example.com');
    expect(out).toContain('2 * 3 = 6');
    expect(out).not.toContain('\\_');
    expect(out).not.toContain('\\*');
  });

  it('returns an empty string for empty or whitespace-only input', async () => {
    expect(await htmlToPlainText('')).toBe('');
    expect(await htmlToPlainText('   \n\t ')).toBe('');
  });

  it('decodes unicode and basic entities', async () => {
    const out = await htmlToPlainText('<p>Héllo ✓ &amp; &lt;tag&gt;</p>');
    expect(out).toContain('Héllo ✓ & <tag>');
  });

  it('strips script, style and comment content', async () => {
    const out = await htmlToPlainText('<script>alert(1)</script><style>.x{}</style><!-- c --><p>visible</p>');
    expect(out).toBe('visible');
  });

  it('returns empty text for HTML with no visible content instead of leaking invisible script/style text', async () => {
    // mailparser converts these legitimately to empty text (no
    // textConversionError), so no error is raised and no content is invented.
    expect(await htmlToPlainText('<script>alert(1)</script>')).toBe('');
    expect(await htmlToPlainText('<style>.x{}</style><!-- comment -->')).toBe('');
  });

  it('rejects with an explicit conversion error when mailparser refuses deep nesting', async () => {
    // Necessarily changed expectation: refused conversions no longer fall back
    // to tag stripping (which could not distinguish visible text from invisible
    // script/style content); they surface an explicit error instead.
    const deep = '<div>'.repeat(5000) + 'Fish &amp; Chips' + '</div>'.repeat(5000);
    await expect(htmlToPlainText(deep)).rejects.toThrow(/conversion refused/);
  });

  it('does not expose script/style content when conversion is refused, including mixed-case tags', async () => {
    // Reported discrepancy: the tag-stripping fallback delivered normally
    // invisible script/style content as plain text on refused conversions.
    // Mixed-case tags must not bypass the protection; no content is returned
    // at all — the refusal surfaces as an explicit error.
    const deep = (inner: string) => '<div>'.repeat(5000) + inner + '</div>'.repeat(5000);
    await expect(htmlToPlainText(deep('<p>Visible text</p><script>alert(1)</script><style>.x{}</style>')))
      .rejects.toThrow(/conversion refused/);
    await expect(htmlToPlainText(deep('<p>Visible text</p><ScRiPt>alert(1)</sCrIpT><STYLE>.x{}</STYLE><!-- hidden -->')))
      .rejects.toThrow(/conversion refused/);
  });

  it('drops mixed-case script/style content on successful conversion', async () => {
    // Successful conversions already exclude invisible content, any tag case.
    const out = await htmlToPlainText('<p>Visible text</p><SCRIPT>alert(1)</SCRIPT><Style>.x{}</Style>');
    expect(out).toBe('Visible text');
  });

  it('handles malformed HTML without throwing', async () => {
    await expect(htmlToPlainText('<div><p>unclosed')).resolves.toContain('unclosed');
    await expect(htmlToPlainText('a < b and <<<>>>')).resolves.toContain('a < b');
  });
});
