import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ImapService } from '../src/services/imap-service.js';
import { ImapFlow } from 'imapflow';

/**
 * Regression coverage for textAsHtml exposure: normal email retrieval must not
 * carry an additional (uncapped) HTML copy of the message, while the
 * draft-composition path keeps textAsHtml for quoting.
 */

// multipart/alternative with a genuine text/plain part and a substantive HTML part
const source = Buffer.from(
  'MIME-Version: 1.0\r\n' +
  'Content-Type: multipart/alternative; boundary="b"\r\n' +
  'From: Alice <alice@example.org>\r\n' +
  'To: Me <me@example.com>\r\n' +
  'Subject: Report\r\n' +
  'Date: Wed, 01 Jan 2026 12:00:00 +0000\r\n' +
  'Message-ID: <report@example.com>\r\n' +
  '\r\n' +
  '--b\r\n' +
  'Content-Type: text/plain\r\n' +
  '\r\n' +
  'Plain summary. '.repeat(20) + '\r\n' +
  '--b\r\n' +
  'Content-Type: text/html\r\n' +
  '\r\n' +
  '<p>Report:</p><table><tr><td>Q1</td><td>Q2</td></tr></table><p>' + 'Detail. '.repeat(40) + '</p>\r\n' +
  '--b--\r\n',
);

describe('textAsHtml exposure', () => {
  let service: ImapService;

  beforeEach(() => {
    service = new ImapService();
    const client = {
      usable: true,
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      fetchOne: vi.fn(async () => ({ source, flags: ['\\Seen'] })),
    } as unknown as ImapFlow;
    vi.spyOn(service as any, 'ensureConnected').mockResolvedValue(client);
  });

  it('normal retrieval does not expose textAsHtml and respects body caps', async () => {
    // raw-HTML format with a content cap: fields are capped, no extra HTML copy
    const capped = await service.getEmailContent('acc1', 'INBOX', 1, { bodyFormat: 'html', bodyMaxLength: 40 });
    expect(capped.textAsHtml).toBeUndefined();
    expect(capped.htmlContent!.length).toBeLessThanOrEqual(40);
    expect(capped.textContent!.length).toBeLessThanOrEqual(40);

    // raw-HTML format without a cap: full htmlContent, but still no textAsHtml copy
    const full = await service.getEmailContent('acc1', 'INBOX', 1, { bodyFormat: 'html' });
    expect(full.textAsHtml).toBeUndefined();
    expect(full.htmlContent).toContain('<table>');

    // default markdown format likewise exposes no textAsHtml
    const markdown = await service.getEmailContent('acc1', 'INBOX', 1);
    expect(markdown.textAsHtml).toBeUndefined();
  });

  it('draft retrieval keeps textAsHtml for quoting', async () => {
    const draft = await service.getEmailContentForDraft('acc1', 'INBOX', 1);
    expect(draft.textAsHtml).toBeDefined();
    expect(draft.textAsHtml).toContain('Plain summary');
  });
});
