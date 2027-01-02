import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { composeForwardBody } from '../src/utils/reply-forward-helpers.js';

const mockDate = new Date('2026-01-01T12:00:00Z');

// Mock email for testing
const mockOriginalEmail = {
  from: 'sender@example.com',
  to: ['recipient@example.com', 'user@example.com'],
  subject: 'Original Subject',
  date: mockDate,
  messageId: '<original@example.com>',
  inReplyTo: '<parent@example.com>',
  references: ['<grandparent@example.com>', '<parent@example.com>'],
  textContent: 'Original message',
  htmlContent: '<p>Original message</p>',
  headers: {
    'references': '<grandparent@example.com> <parent@example.com>'
  },
};

const mockAccount = {
  id: 'acc1',
  email: 'user@example.com',
  user: 'user@example.com',
  defaultBcc: ['archive@example.com']
};

describe('Forward Draft Helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Body composition', () => {
    it('should compose forward body with header block', async () => {
      const result = await composeForwardBody('Please see this', undefined, mockOriginalEmail, true);

      expect(result.text).toContain('Please see this');
      expect(result.text).toContain('---------- Forwarded message ----------');
      expect(result.text).toContain('From: sender@example.com');
      expect(result.text).toContain('Subject: Original Subject');
      expect(result.text).toContain('To: recipient@example.com,user@example.com');
      expect(result.text).toContain('Original message');
    });

    it('should compose forward body without original content', async () => {
      const result = await composeForwardBody('Just the intro', undefined, mockOriginalEmail, false);

      expect(result.text).toBe('Just the intro');
      expect(result.text).not.toContain('Forwarded message');
      expect(result.text).not.toContain('Original message');
    });

    it('should handle HTML forward body', async () => {
      const result = await composeForwardBody('Intro', '<p>HTML intro</p>', mockOriginalEmail, true);

      expect(result.html).toContain('HTML intro');
      expect(result.html).toContain('Forwarded message');
      expect(result.html).toContain('Original message');
    });

    it('should handle empty new content', async () => {
      const result = await composeForwardBody('', undefined, mockOriginalEmail, true);

      // Should still include quoted content even with empty new content
      expect(result.text).toContain('Original message');
    });

    it('should handle undefined new content', async () => {
      const result = await composeForwardBody(undefined, undefined, mockOriginalEmail, true);

      expect(result.text).toContain('Original message');
    });

    it('should derive the text part from HTML when only HTML new content is supplied', async () => {
      const withQuoted = await composeForwardBody(undefined, '<p>Caller HTML content</p>', mockOriginalEmail, true);
      expect(withQuoted.text).toContain('Caller HTML content');
      expect(withQuoted.text).toContain('---------- Forwarded message ----------');

      const withoutQuoted = await composeForwardBody(undefined, '<p>Caller HTML content</p>', mockOriginalEmail, false);
      expect(withoutQuoted.text).toContain('Caller HTML content');
      expect(withoutQuoted.text).not.toContain('Forwarded message');
    });
  });

  describe('Deeply nested HTML conversion', () => {
    // Deeply nested markup (~2000+ levels) overflows the call stack of a
    // recursive HTML-to-text walk, which untrusted email HTML can reach through
    // the quoting path. mailparser refuses conversion past 1000 levels and
    // htmlToPlainText surfaces that refusal as an explicit error, so the path
    // stays bounded and never crashes. Necessarily changed expectation: the
    // forward now rejects with the conversion error instead of completing with
    // best-effort fallback text.
    it('should reject cleanly with a bounded conversion error for deeply nested HTML-only email, without stack overflow', async () => {
      const deepHtml = '<div>'.repeat(10000) + 'Deep content' + '</div>'.repeat(10000);
      const base = { ...mockOriginalEmail, headers: { 'content-type': 'text/html' }, textContent: undefined };

      // htmlContent branch (textAsHtml unavailable)
      await expect(composeForwardBody('Please see this', undefined, { ...base, textAsHtml: undefined, htmlContent: deepHtml }, true))
        .rejects.toThrow(/conversion refused/);

      // textAsHtml branch
      await expect(composeForwardBody('Please see this', undefined, { ...base, textAsHtml: deepHtml, htmlContent: undefined }, true))
        .rejects.toThrow(/conversion refused/);
    });
  });

  describe('MIME structure handling for HTML-only detection', () => {
    // Test the isHtmlOnlyMessage helper with various MIME structures
    // to ensure it correctly detects whether a genuine text/plain part exists

    // Helper to create EmailContent from parsed source
    function createEmailContentFromSource(source: string): Promise<any> {
      const { simpleParser } = require('mailparser');
      return simpleParser(source).then((parsed: any) => {
        const headers: Record<string, string | string[]> = {};
        const headerToString = (v: unknown): string => {
          if (typeof v === 'string') return v;
          if (v && typeof v === 'object' && 'text' in v) return String((v as { text: string }).text);
          if (v && typeof v === 'object' && 'value' in v) return String((v as { value: string }).value);
          if (v && typeof v === 'object') return JSON.stringify(v);
          return String(v);
        };

        if (parsed.headers) {
          for (const [key, value] of parsed.headers) {
            if (typeof value === 'string') {
              headers[key] = value;
            } else if (Array.isArray(value)) {
              headers[key] = value.map(headerToString);
            } else {
              headers[key] = headerToString(value);
            }
          }
        }

        // Normalize contentId: mailparser may include angle brackets
        const normalizeCid = (value: string | undefined): string | undefined =>
          value ? value.trim().replace(/^<|>$/g, '') : undefined;

        return {
          from: parsed.from?.text || '',
          to: parsed.to ? (Array.isArray(parsed.to) ? parsed.to.map((t: any) => t.text || '') : [parsed.to.text || '']) : [],
          subject: parsed.subject || '',
          date: parsed.date || new Date(),
          messageId: parsed.messageId || '',
          headers,
          textContent: parsed.text || undefined,
          htmlContent: parsed.html || undefined,
          textAsHtml: parsed.textAsHtml || undefined,
          attachments: (parsed.attachments || []).map((att: any) => ({
            filename: att.filename || 'unknown',
            contentType: att.contentType || 'application/octet-stream',
            size: att.size || 0,
            contentId: att.contentId,
            contentDisposition: att.contentDisposition,
            cid: normalizeCid(att.cid || att.contentId),
          }))
        };
      });
    }

    it('should detect HTML-only for text/html top-level', async () => {
      const source = 'Content-Type: text/html\n\n<p>HTML only content</p>';
      const email = await createEmailContentFromSource(source);

      expect(email.textContent).toBeDefined();
      expect(email.textContent).toContain('HTML only content');
      expect(email.htmlContent).toBeDefined();

      const result = await composeForwardBody('Reply', undefined, email, true);
      expect(result.text).toContain('Reply');
      expect(result.text).toContain('HTML only content');
    });

    it('should detect genuine text/plain in multipart/alternative', async () => {
      const source = `MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="b"

--b
Content-Type: text/plain

Plain text version

--b
Content-Type: text/html

<p>HTML version</p>

--b--`;
      const email = await createEmailContentFromSource(source);

      expect(email.textContent).toBeDefined();
      expect(email.textContent).toContain('Plain text version');
      expect(email.htmlContent).toBeDefined();

      const result = await composeForwardBody('Reply', undefined, email, true);
      expect(result.text).toContain('Reply');
      expect(result.text).toContain('Plain text version');
    });

    it('should detect HTML-only for multipart/related with text/html + inline image', async () => {
      const source = `MIME-Version: 1.0
Content-Type: multipart/related; boundary="b"; type="text/html"

--b
Content-Type: text/html

<p>HTML with image: <img src="cid:logo"></p>

--b
Content-Type: image/png
Content-ID: <logo>
Content-Disposition: inline
Content-Transfer-Encoding: base64

iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==

--b--`;
      const email = await createEmailContentFromSource(source);

      expect(email.textContent).toBeUndefined();
      expect(email.htmlContent).toBeDefined();
      expect(email.textAsHtml).toBeUndefined();

      const result = await composeForwardBody('Reply', undefined, email, true);
      expect(result.text).toContain('Reply');
      // Body should be included via htmlContent fallback
      expect(result.text).toContain('HTML with image');
      expect(result.html).toBeDefined();
      expect(result.html).toContain('HTML with image');
    });

    it('should detect HTML-only for multipart/mixed with text/html + attachment', async () => {
      const source = `MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b"

--b
Content-Type: text/html

<p>HTML content only</p>

--b
Content-Type: application/pdf
Content-Disposition: attachment; filename="doc.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcOkw0zrBEY:

--b--`;
      const email = await createEmailContentFromSource(source);

      expect(email.textContent).toBeUndefined();
      expect(email.htmlContent).toBeDefined();
      expect(email.textAsHtml).toBeUndefined();

      const result = await composeForwardBody('Reply', undefined, email, true);
      expect(result.text).toContain('Reply');
      // Body should be included via htmlContent fallback
      expect(result.text).toContain('HTML content only');
      expect(result.html).toBeDefined();
      expect(result.html).toContain('HTML content only');
    });

    it('should preserve meaningful HTML structure (tables) from htmlContent in forward quotes', async () => {
      const source = `MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="b"

--b
Content-Type: text/plain

Plain summary without the table.

--b
Content-Type: text/html

<p>Report:</p><table><tr><td>Q1</td><td>Q2</td></tr></table>

--b--`;
      const email = await createEmailContentFromSource(source);

      const result = await composeForwardBody('See below', undefined, email, true);
      // The HTML quote keeps the original's actual htmlContent, including structure
      // that is absent from the plain-text representation
      expect(result.html).toBeDefined();
      expect(result.html).toContain('<table');
      expect(result.html).toContain('Q1');
      expect(result.html).toContain('Q2');
      // Plain-text content selection is unchanged: a genuine text/plain part is
      // quoted directly rather than converted from the HTML
      expect(result.text).toContain('Plain summary without the table.');
    });

    it('should handle multipart/mixed HTML-only in forward drafts', async () => {
      const source = `MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b"

--b
Content-Type: text/html

<p>Here is the proposal that I wrote on the topic earlier</p>

--b
Content-Type: application/pdf
Content-Disposition: attachment; filename="proposal.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcOkw0zrBEY:

--b--`;
      const email = await createEmailContentFromSource(source);

      expect(email.textContent).toBeUndefined();
      expect(email.htmlContent).toBeDefined();
      expect(email.textAsHtml).toBeUndefined();

      const result = await composeForwardBody('Please see this', undefined, email, true);
      expect(result.text).toContain('Please see this');
      expect(result.text).toContain('Here is the proposal that I wrote on the topic earlier');
      expect(result.html).toBeDefined();
      expect(result.html).toContain('Here is the proposal that I wrote on the topic earlier');
    });

    it('should detect genuine text/plain in nested multipart/alternative', async () => {
      const source = `MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b"

--b
MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="c"

--c
Content-Type: text/plain

Nested plain text content.

--c
Content-Type: text/html

<p>Nested HTML content.</p>

--c--

--b
Content-Type: application/pdf
Content-Disposition: attachment; filename="doc.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcOkw0zrBEY:

--b--`;
      const email = await createEmailContentFromSource(source);

      expect(email.textContent).toBeDefined();
      expect(email.textContent).toContain('Nested plain text content');
      expect(email.htmlContent).toBeDefined();

      const result = await composeForwardBody('Reply', undefined, email, true);
      expect(result.text).toContain('Reply');
      expect(result.text).toContain('Nested plain text content');
    });

    describe('Attachment metadata preservation in EmailContent', () => {
      it('should include attachment metadata from parsed message', async () => {
        const source = `MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b"

--b
Content-Type: text/html

<p>HTML body</p>

--b
Content-Type: application/pdf
Content-Disposition: attachment; filename="document.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcOkw0zrBEY:

--b--`;
        const email = await createEmailContentFromSource(source);

        expect(email.attachments).toBeDefined();
        expect(email.attachments.length).toBe(1);
        expect(email.attachments[0].filename).toBe('document.pdf');
        expect(email.attachments[0].contentType).toBe('application/pdf');
        expect(email.attachments[0].size).toBeGreaterThan(0);
        expect(email.attachments[0].contentDisposition).toBe('attachment');
      });

      it('should include inline attachment metadata with cid', async () => {
        const source = `MIME-Version: 1.0
Content-Type: multipart/related; boundary="b"; type="text/html"

--b
Content-Type: text/html

<p><img src="cid:logo123"></p>

--b
Content-Type: image/png
Content-ID: <logo123>
Content-Disposition: inline
Content-Transfer-Encoding: base64

iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==

--b--`;
        const email = await createEmailContentFromSource(source);

        expect(email.attachments).toBeDefined();
        expect(email.attachments.length).toBe(1);
        expect(email.attachments[0].contentDisposition).toBe('inline');
        expect(email.attachments[0].contentId).toBe('<logo123>');
        expect(email.attachments[0].cid).toBe('logo123');
      });

      it('should preserve duplicate filenames from original message', async () => {
        // Create a message with two attachments having the same filename but different content
        const source = `MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b"

--b
Content-Type: text/plain

Body text

--b
Content-Type: application/pdf
Content-Disposition: attachment; filename="document.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcOkw0zrBEY1

--b
Content-Type: application/pdf
Content-Disposition: attachment; filename="document.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcOkw0zrBEY2

--b--`;
        const email = await createEmailContentFromSource(source);

        // Both attachments should be present with same filename but distinct metadata
        expect(email.attachments).toHaveLength(2);
        expect(email.attachments[0].filename).toBe('document.pdf');
        expect(email.attachments[1].filename).toBe('document.pdf');
        // Both should have 'attachment' disposition
        expect(email.attachments[0].contentDisposition).toBe('attachment');
        expect(email.attachments[1].contentDisposition).toBe('attachment');
      });
    });

    describe('SafeLinks cleanup in quoted HTML', () => {
      // Test that http/https SafeLinks are unwrapped
      it('should unwrap SafeLink with http destination', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?url=http%3A%2F%2Fexample.com%2F&data=test">Example</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('http://example.com/');
        expect(result.html).not.toContain('safelinks.protection.outlook.com');
      });

      it('should unwrap SafeLink with https destination', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fsecure.example.com%2Fpage&data=test">Secure</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('https://secure.example.com/page');
        expect(result.html).not.toContain('safelinks.protection.outlook.com');
      });

      // Test that unsafe URL schemes are NOT unwrapped
      it('should NOT unwrap SafeLink with javascript: destination', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?url=javascript%3Aalert%281%29&data=test">Click</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        // Should NOT be unwrapped - still contains SafeLink domain
        expect(result.html).toContain('safelinks.protection.outlook.com');
        expect(result.html).not.toContain('javascript:alert(1)');
      });

      it('should NOT unwrap SafeLink with data: destination', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?url=data%3Atext%2Fhtml%2C%3Cscript%3Ealert%281%29%3C%2Fscript%3E&data=test">Click</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        // Should NOT be unwrapped - still contains SafeLink domain
        expect(result.html).toContain('safelinks.protection.outlook.com');
        expect(result.html).not.toContain('data:text/html');
      });

      // Test edge cases
      it('should preserve human-readable text with SafeLink href', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fsocial.example.com&data=test">Visit our social media page</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('social.example.com');
        expect(result.html).toContain('Visit our social media page');
        expect(result.html).not.toContain('safelinks.protection.outlook.com');
      });

      it('should leave ordinary URLs unchanged', async () => {
        const source = `Content-Type: text/html

<p><a href="https://www.example.com">Example Website</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('https://www.example.com');
        expect(result.html).toContain('Example Website');
      });

      it('should leave malformed SafeLinks unchanged', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?invalid=no-url-param">Broken SafeLink</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('safelinks.protection.outlook.com');
      });

      it('should handle SafeLinks in HTML-only email', async () => {
        const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'outlook-safelinks-html-only.eml'), 'utf8');
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Test reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('http://www.example.com/page');
        expect(result.html).not.toContain('safelinks.protection.outlook.com');
      });

      it('should handle SafeLink with & in query parameters', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fexample.com%2Fpage%3Ffoo%3D1%26bar%3D2&data=test">Link</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('https://example.com/page?foo=1&amp;bar=2');
        expect(result.html).not.toContain('safelinks.protection.outlook.com');
      });

      it('should preserve existing entity text in human-readable anchors', async () => {
        const source = `Content-Type: text/html

<p><a href="https://eur02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fexample.com%2Fmenu&data=test">Fish &amp; Chips</a></p>`;
        const email = await createEmailContentFromSource(source);

        const result = await composeForwardBody('Reply', undefined, email, true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain('Fish &amp; Chips');
        expect(result.html).not.toContain('Fish &amp;amp; Chips');
        expect(result.html).not.toContain('safelinks.protection.outlook.com');
      });
    });
  });

  describe('SafeLinks anchor scanning robustness', () => {
    // Reference implementation: the previous regex-based anchor matching
    // (/<a\s+([^>]*?)href="([^"]*)"([^>]*?)>([^<]*)<\/a>/g with the same
    // unwrap/rebuild logic). Production code now uses a linear-time scan;
    // these tests pin byte-equivalent behaviour on realistic and tricky markup.
    const SL = 'https://eur02.safelinks.protection.outlook.com/?url=http%3A%2F%2Fexample.com%2F&data=test';
    const SL2 = 'https://eur02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fsecure.example.com%2Fpage&data=test';

    const refEscapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const refEscapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
    const referenceCleanSafeLinks = (html: string): string => {
      const unwrap = (rawValue: string): string | undefined => {
        try {
          const url = new URL(rawValue);
          if (!url.hostname.endsWith('.safelinks.protection.outlook.com')) return undefined;
          const originalUrl = url.searchParams.get('url');
          if (!originalUrl) return undefined;
          if (!['http:', 'https:'].includes(new URL(originalUrl).protocol)) return undefined;
          return originalUrl;
        } catch {
          return undefined;
        }
      };
      return html.replace(/<a\s+([^>]*?)href="([^"]*)"([^>]*?)>([^<]*)<\/a>/g, (match, beforeHref, href, afterHref, textContent) => {
        const unescapedText = textContent.replace(/&amp;/g, '&');
        const unwrappedHref = unwrap(href);
        const unwrappedText = unwrap(unescapedText.trim());
        if (unwrappedHref === undefined && unwrappedText === undefined) return match;
        let newHref = href;
        let newText = textContent;
        if (unwrappedHref !== undefined) {
          newHref = refEscapeAttr(unwrappedHref);
          if (unescapedText.trim() === href) newText = refEscapeText(unwrappedHref);
        }
        if (unwrappedText !== undefined) newText = refEscapeText(unwrappedText);
        const normalizedBeforeHref = beforeHref.trim() ? beforeHref.trim() + ' ' : '';
        return `<a ${normalizedBeforeHref}href="${newHref}"${afterHref}>${newText}</a>`;
      });
    };

    const quotingEmail = (html: string) => ({
      ...mockOriginalEmail,
      textContent: 'Original message',
      htmlContent: html,
      textAsHtml: html,
      headers: { 'content-type': 'text/html' },
    });

    it('matches the previous regex behaviour on realistic and tricky anchor markup', async () => {
      const inputs = [
        `<p><a href="${SL}">Example</a></p>`,
        `<p><a href="https://example.com">${SL}</a></p>`,
        `<p><a href="${SL}">${SL}</a></p>`,
        '<p><a href="https://example.com">Example</a></p>',
        '<p><a href="https://eur02.safelinks.protection.outlook.com/?url=javascript%3Aalert%281%29">Click</a></p>',
        `<p><a class="btn" href="${SL}" target="_blank">Example</a></p>`,
        `<p><a href="${SL}" class="btn">Example</a></p>`,
        '<p><a href="https://example.com/a>b">text</a></p>',
        `<p><a href="${SL}">One</a> and <a href="${SL2}">Two</a></p>`,
        `<p><a\nhref="${SL}">Example</a></p>`,
        `<p><a href="${SL}">text</p>`,
        `<p><a href="${SL}">text</a</p>`,
        `<p><a href="https://x.com">see <a href="${SL}">link</a></a></p>`,
        `<p>x</p><a href="${SL}"></a>`,
        `<p><a href='${SL}'>text</a></p>`,
        `<p><A HREF="${SL}">text</A></p>`,
        '<p><a href="https://x.com">A &amp; B</a></p>',
        `<p><a href="${SL}&amp;extra=1">text</a></p>`,
        '<a href="x" '.repeat(50) + '>' + '<a href="y">t</a><p>tail</p>',
        '<a href="'.repeat(50) + 'x</a><p>tail</p>',
        '<a href="x'.repeat(50) + '">' + '</a><p>tail</p>',
        (`<a href="${SL}">Example</a>`).repeat(200) + '<p>tail</p>',
        '<p><a name="top">text</a></p>',
        `<p><a href="${SL}>text</a></p>`,
        `<p><a href="${SL}">a > b</a></p>`,
      ];
      for (const input of inputs) {
        const expected = referenceCleanSafeLinks(input);
        const result = await composeForwardBody('Reply', undefined, quotingEmail(input), true);
        expect(
          result.html?.endsWith(`<blockquote type="cite">${expected}</blockquote>`),
          `quoted HTML mismatch for input: ${input.slice(0, 80)}`
        ).toBe(true);
      }
    });

    it('completes pathological anchor markup without quadratic backtracking', { timeout: 20000 }, async () => {
      // Untrusted email HTML reaches cleanSafeLinks through the quoting path.
      // The previous regex backtracked quadratically on these shapes
      // (>25s measured each); the linear scan completes in milliseconds.
      // The generous timeout guards the regression without asserting exact
      // wall-clock timings.
      const noGtNoClose = '<a href="'.repeat(20000) + 'x';
      const result = await composeForwardBody('Fwd', undefined, quotingEmail(noGtNoClose), true);
      expect(result.html).toContain('<a href="');
      expect(result.text).toContain('x');

      const farGtFailingClose = '<a href="x" '.repeat(4000) + '>' + '<a href="y">t</a>';
      const result2 = await composeForwardBody('Fwd', undefined, quotingEmail(farGtFailingClose), true);
      expect(result2.html).toContain('<a href="y">t</a>');
    });
  });

  describe('HTML escaping', () => {
    it('should escape hostile from address in forward HTML', async () => {
      const hostileEmail = {
        ...mockOriginalEmail,
        from: 'Evil <attacker@example.com> & <script>alert(1)</script>'
      };

      const result = await composeForwardBody('My reply', undefined, hostileEmail, true);
      expect(result.html).toBeDefined();

      // Should escape hostile content
      expect(result.html).toContain('&lt;attacker@example.com&gt;');
      expect(result.html).toContain('&amp;');
      expect(result.html).toContain('&lt;script&gt;');
      expect(result.html).not.toContain('<script>');
      expect(result.html).not.toContain('attacker@example.com> & <script');
    });

    it('should escape hostile subject in forward HTML', async () => {
      const hostileEmail = {
        ...mockOriginalEmail,
        subject: 'Hello <script>alert(1)</script> & "test"'
      };

      const result = await composeForwardBody('My forward', undefined, hostileEmail, true);
      expect(result.html).toBeDefined();

      // Should escape hostile content in subject (HTML text context: quotes don't need escaping)
      expect(result.html).toContain('&lt;script&gt;');
      expect(result.html).toContain('&amp;');
      expect(result.html).toContain('"test"'); // Quotes in text content don't need HTML escaping
      expect(result.html).not.toContain('<script>');
      expect(result.html).not.toContain('& "test"');
    });

    it('should escape textContent fallback with special characters', async () => {
      const emailWithSpecialChars = {
        ...mockOriginalEmail,
        textContent: 'A & B < C > D',
        textAsHtml: undefined,
        htmlContent: undefined
      };

      const result = await composeForwardBody('My reply', undefined, emailWithSpecialChars, true);
      expect(result.html).toBeDefined();

      // Should escape special characters in fallback text
      expect(result.html).toContain('A &amp; B &lt; C &gt; D');
      expect(result.html).not.toContain('A & B < C > D');
    });

    it('should escape newContentText with special characters', async () => {
      // Need includeQuotedOriginal=true and original content to trigger HTML generation
      const result = await composeForwardBody('A & B < C > D', undefined, mockOriginalEmail, true);
      expect(result.html).toBeDefined();

      // Should preserve paragraph structure and escape special characters
      expect(result.html).toContain('&amp;');
      expect(result.html).toContain('&lt;');
      expect(result.html).toContain('&gt;');
      expect(result.html).not.toContain('A & B < C > D');
    });

    it('should escape hostile to addresses in forward HTML', async () => {
      const hostileEmail = {
        ...mockOriginalEmail,
        to: ['Attacker <evil@example.com> & <script>alert(1)</script>']
      };

      const result = await composeForwardBody('My forward', undefined, hostileEmail, true);
      expect(result.html).toBeDefined();

      // Should escape hostile content in To field
      expect(result.html).toContain('&lt;evil@example.com&gt;');
      expect(result.html).toContain('&amp;');
      expect(result.html).toContain('&lt;script&gt;');
      expect(result.html).not.toContain('<script>');
    });
  });

  describe('toEmailAttachments helper', () => {
    // Import the helper directly for unit testing - use dynamic import in beforeEach
    let toEmailAttachments: any;

    beforeEach(async () => {
      ({ toEmailAttachments } = await import('../src/tools/email-tools.js'));
    });

    it('should convert mailparser attachments, preserving inline and cid, and handle edge cases', () => {
      // Happy path: ordinary attachment
      const ordinaryAttachments = [
        {
          filename: 'document.pdf',
          content: Buffer.from('PDF content'),
          contentType: 'application/pdf',
          contentDisposition: 'attachment',
          contentId: undefined,
          cid: undefined,
          size: 12
        }
      ];
      let result = toEmailAttachments(ordinaryAttachments);
      expect(result).toHaveLength(1);
      expect(result[0].filename).toBe('document.pdf');
      expect(result[0].content).toEqual(Buffer.from('PDF content'));
      expect(result[0].contentType).toBe('application/pdf');
      expect(result[0].contentDisposition).toBeUndefined();
      expect(result[0].cid).toBeUndefined();

      // Inline with CID preservation
      const inlineAttachments = [
        {
          filename: 'logo.png',
          content: Buffer.from('PNG content'),
          contentType: 'image/png',
          contentDisposition: 'inline',
          contentId: '<logo123>',
          cid: 'logo123',
          size: 20
        }
      ];
      result = toEmailAttachments(inlineAttachments);
      expect(result).toHaveLength(1);
      expect(result[0].contentDisposition).toBe('inline');
      expect(result[0].cid).toBe('logo123');

      // Edge cases
      expect(toEmailAttachments([])).toHaveLength(0);
      expect(toEmailAttachments(undefined as any)).toHaveLength(0);
    });

    it('should support merging original and caller-supplied attachments', () => {
      const originalAttachments = [
        {
          filename: 'original.pdf',
          content: Buffer.from('original content'),
          contentType: 'application/pdf',
          contentDisposition: 'attachment',
          size: 100
        }
      ];
      const callerSuppliedAttachments: any[] = [
        {
          filename: 'new.txt',
          content: Buffer.from('new content'),
          contentType: 'text/plain'
        }
      ];

      const convertedOriginals = toEmailAttachments(originalAttachments);
      const allAttachments = [...convertedOriginals, ...callerSuppliedAttachments];

      expect(allAttachments).toHaveLength(2);
      expect(allAttachments[0].filename).toBe('original.pdf');
      expect(allAttachments[1].filename).toBe('new.txt');
    });
  });
});

describe('Tool Registration', () => {
  it('should have READ_ONLY_TOOLS exported', async () => {
    // Import the tools registration to verify it exists
    const { READ_ONLY_TOOLS } = await import('../src/tools/index.js');

    expect(typeof READ_ONLY_TOOLS).toBe('object');
    expect(Array.isArray(READ_ONLY_TOOLS)).toBe(true);
  });

  it('should not include draft tools in read-only mode', async () => {
    const { READ_ONLY_TOOLS } = await import('../src/tools/index.js');

    expect(READ_ONLY_TOOLS).not.toContain('imap_save_forward_draft');

    // But should include read-only tools
    expect(READ_ONLY_TOOLS).toContain('imap_search_emails');
    expect(READ_ONLY_TOOLS).toContain('imap_get_email');
  });
});
