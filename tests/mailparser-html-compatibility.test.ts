import { describe, expect, it } from 'vitest';
import { simpleParser } from 'mailparser';

// Exercise the real MIME -> HTML parser -> text converter dependency chain.
// Service unit tests mock simpleParser and would miss parser ABI changes.
const message = (contentType: string, body: string): string => [
  'From: sender@example.test',
  'To: receiver@example.test',
  'Subject: Parser compatibility fixture',
  'MIME-Version: 1.0',
  `Content-Type: ${contentType}`,
  '',
  body,
].join('\r\n');

describe('real mailparser HTML compatibility', () => {
  it('converts HTML-only mail with entities, Unicode and links', async () => {
    const parsed = await simpleParser(message('text/html; charset=utf-8',
      '<p>Grüße &amp; welcome</p><p><a href="https://example.test/">Details</a></p>'));
    expect(parsed.text).toContain('Grüße & welcome');
    expect(parsed.text).toContain('Details [https://example.test/]');
    expect(parsed.html).toContain('&amp;');
    expect(parsed.attachments).toHaveLength(0);
  });

  it('keeps plain and HTML alternatives distinct', async () => {
    const parsed = await simpleParser(message('multipart/alternative; boundary="alternative-fixture"', [
      '--alternative-fixture',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Original plain text',
      '--alternative-fixture',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Original <strong>HTML</strong> text</p>',
      '--alternative-fixture--',
    ].join('\r\n')));
    expect(parsed.text?.trim()).toBe('Original plain text');
    expect(parsed.html).toContain('<strong>HTML</strong>');
  });

  it('preserves attachment bytes and content IDs while reading HTML mail', async () => {
    const bytes = Buffer.from('synthetic inline image');
    const parsed = await simpleParser(message('multipart/related; boundary="related-fixture"', [
      '--related-fixture',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Image caption</p><img src="cid:logo@fixture" alt="Logo">',
      '--related-fixture',
      'Content-Type: image/png; name="logo.png"',
      'Content-Disposition: inline; filename="logo.png"',
      'Content-ID: <logo@fixture>',
      'Content-Transfer-Encoding: base64',
      '',
      bytes.toString('base64'),
      '--related-fixture--',
    ].join('\r\n')));
    // Inline CID messages retain their HTML even when the converter declines
    // to produce plain text; the previous dependency chain behaves likewise.
    expect(parsed.html).toContain('Image caption');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].content).toEqual(bytes);
    expect(parsed.attachments[0].filename).toBe('logo.png');
    expect(parsed.attachments[0].contentId).toBe('<logo@fixture>');
  });

  it('extracts nested document text and table cells', async () => {
    const body = '<div>'.repeat(128) + '<p>Nested content</p>' + '</div>'.repeat(128)
      + '<table><tr><td>First cell</td><td>Second cell</td></tr></table>';
    const parsed = await simpleParser(message('text/html; charset=utf-8', body));
    expect(parsed.text).toContain('Nested content');
    expect(parsed.text).toContain('First cell');
    expect(parsed.text).toContain('Second cell');
  });
});
