import { describe, it, expect, vi, beforeEach } from 'vitest';
import { emailTools } from '../src/tools/email-tools.js';

/**
 * Handler-level tests for imap_save_forward_draft.
 * Covers: actual registered handler, IMAP-only accounts, composeRaw -> appendMessage flow,
 * no sendEmail, Bcc, attachment handling and diagnostics.
 */

let saveForwardDraftHandler: Function;

const mockServer = {
  registerTool: vi.fn((name: string, _schema: any, handler: Function) => {
    if (name === 'imap_save_forward_draft') saveForwardDraftHandler = handler;
  }),
};

const mockOriginalEmail = {
  uid: 1,
  from: 'Alice <alice@example.org>',
  to: ['Me <me@example.com>', 'Bob <bob@example.org>'],
  cc: ['carol@example.org'],
  subject: 'Plans',
  date: new Date('2026-01-01T12:00:00Z'),
  messageId: '<m3@example.org>',
  inReplyTo: '<m2@example.org>',
  references: ['<m1@example.org>', '<m2@example.org>'],
  textContent: 'Original message',
  htmlContent: '<p>Original message</p>',
  textAsHtml: '<p>Original message</p>',
  attachments: [{ filename: 'file.pdf', contentType: 'application/pdf', size: 1000 }],
  customKeywords: [],
  flags: [],
  headers: {},
};

const mockAttachment = {
  filename: 'file.pdf',
  content: Buffer.from('pdf content'),
  contentType: 'application/pdf',
  size: 1000,
};

const imapOnlyAccount: any = {
  id: 'acc1',
  name: 'IMAP Only',
  email: 'me@example.com',
  user: 'me@example.com',
  defaultBcc: ['archive@example.com'],
  allowedFrom: ['alias@example.com'],
};

const mockImapService = {
  getEmailContentForDraft: vi.fn(async () => mockOriginalEmail),
  getEmailContent: vi.fn(async () => mockOriginalEmail),
  getOriginalAttachments: vi.fn(async () => [mockAttachment]),
  appendMessage: vi.fn(async () => true),
  findDraftsFolder: vi.fn(async () => 'Drafts'),
  appendToSentFolder: vi.fn(async () => ({ saved: true, folder: 'Sent' })),
};

const mockSmtpService = {
  composeRaw: vi.fn(async () => Buffer.from('RAW')),
  sendEmail: vi.fn(async () => ({ messageId: '<msg@example.com>', rawMessage: Buffer.from('RAW') })),
};

const mockAccountManager = {
  resolveAccountId: (id: string) => id,
  getAccount: vi.fn(async () => ({ ...imapOnlyAccount })),
};

function registerHandlers() {
  emailTools(
    mockServer as any,
    mockImapService as any,
    mockAccountManager as any,
    mockSmtpService as any,
  );
}

describe('imap_save_forward_draft handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerHandlers();
  });

  it('IMAP-only: composeRaw -> appendMessage, never sendEmail; Bcc; original + caller attachments merged', async () => {
    const result = await saveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      text: 'Check this out',
      bcc: 'extra@example.com',
      includeAttachments: true,
      attachments: [{ filename: 'new.txt', content: 'dmFuZ2Vy' }],
    });

    // Handler invoked
    expect(mockAccountManager.getAccount).toHaveBeenCalledWith('acc1');

    // composeRaw and appendMessage called
    expect(mockSmtpService.composeRaw).toHaveBeenCalled();

    // sendEmail NEVER called
    expect(mockSmtpService.sendEmail).not.toHaveBeenCalled();

    // Original attachments fetched and merged
    expect(mockImapService.getOriginalAttachments).toHaveBeenCalledWith('acc1', 'INBOX', 1);

    // Bcc applied: explicit bcc first, then account defaultBcc (per mergeBcc)
    const composeRawCall = mockSmtpService.composeRaw.mock.calls[0];
    const emailComposer = composeRawCall[1];
    expect(emailComposer.bcc).toEqual(['extra@example.com', 'archive@example.com']);

    // appendMessage called with Drafts
    expect(mockImapService.appendMessage).toHaveBeenCalledWith(
      'acc1',
      'Drafts',
      expect.any(Buffer),
      ['\\Draft', '\\Seen']
    );

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.success).toBe(true);
    expect(parsed.message).toContain('Forward draft saved');
    expect(parsed.attachmentCount).toBe(2); // original + caller
  });

  it('reports diagnostic indices matching the actual attachment order (originals first)', async () => {
    const result = await saveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      includeAttachments: true,
      attachments: [{ filename: 'new.txt', content: 'dmFuZ2Vy' }],
    });

    // Actual MIME part order: original attachment first, then caller-supplied
    const emailComposer = mockSmtpService.composeRaw.mock.calls[0][1];
    expect(emailComposer.attachments.map((a: any) => a.filename)).toEqual(['file.pdf', 'new.txt']);

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.attachmentDiagnostics).toHaveLength(2);
    expect(parsed.attachmentDiagnostics[0]).toMatchObject({ index: 0, filename: 'file.pdf', source: 'original' });
    expect(parsed.attachmentDiagnostics[1]).toMatchObject({ index: 1, filename: 'new.txt', source: 'content' });
  });

  it('derives the text/plain part from caller HTML when only HTML is supplied', async () => {
    await saveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      html: '<p>CALLER_HTML_MARKER</p>',
      includeQuotedOriginal: true,
      includeAttachments: false,
    });

    const emailComposer = mockSmtpService.composeRaw.mock.calls[0][1];
    expect(emailComposer.text).toContain('CALLER_HTML_MARKER');
    expect(emailComposer.text).toContain('---------- Forwarded message ----------');
    expect(emailComposer.html).toContain('CALLER_HTML_MARKER');
  });

  it('skips original attachments when includeAttachments=false and handles append failure', async () => {
    mockImapService.appendMessage.mockResolvedValueOnce(false);

    await expect(
      saveForwardDraftHandler({
        accountId: 'acc1',
        folder: 'INBOX',
        uid: 1,
        to: 'friend@example.com',
        includeAttachments: false,
      })
    ).rejects.toThrow('Failed to append forward draft');

    // Original attachments NOT fetched
    expect(mockImapService.getOriginalAttachments).not.toHaveBeenCalled();
    expect(mockSmtpService.sendEmail).not.toHaveBeenCalled();
  });
});

// Real MIME round-trip tests for content preservation using REAL parser path
// These do NOT mock getEmailContentForDraft. Instead they stub the raw fetch boundary
// (client.fetchOne) so the actual ImapService parser path runs end-to-end.
import { simpleParser } from 'mailparser';
import { SmtpService } from '../src/services/smtp-service.js';
import { ImapService } from '../src/services/imap-service.js';
import { ImapFlow } from 'imapflow';

describe('Real MIME round-trip: content preservation via real parser', () => {
  const realSmtpService = new SmtpService();
  let realSaveForwardDraftHandler: Function;

  const realMockServer = {
    registerTool: vi.fn((name: string, _schema: any, handler: Function) => {
      if (name === 'imap_save_forward_draft') realSaveForwardDraftHandler = handler;
    }),
  };

  const realImapService = new ImapService();

  const realAccountManager = {
    resolveAccountId: (id: string) => id,
    getAccount: vi.fn(async () => ({ ...imapOnlyAccount })),
  };

  // Synthetic raw RFC822 HTML-only message source
  const htmlOnlyRawSource = Buffer.from(`MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\nFrom: Alice <alice@example.org>\r\nTo: Me <me@example.com>, Bob <bob@example.org>\r\nCc: carol@example.org\r\nSubject: Test\r\nDate: Wed, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <test@example.com>\r\nIn-Reply-To: <parent@example.com>\r\nReferences: <ref1@example.com> <ref2@example.com>\r\n\r\n<p>ORIGINAL_HTML_MARKER</p>\r\n`);

  // Mock ImapFlow client for stubbing fetch boundary
  const mockFetchClient = {
    usable: true,
    list: vi.fn(async () => [
      { path: 'INBOX', delimiter: '/', flags: [], specialUse: null },
      { path: 'Drafts', delimiter: '/', flags: ['\\Drafts'], specialUse: '\\Drafts' },
    ]),
    getMailboxLock: vi.fn(async (_folder: string) => ({
      release: vi.fn(),
    })),
    fetchOne: vi.fn(),
    append: vi.fn(async () => true),
  } as unknown as ImapFlow;

  beforeEach(() => {
    vi.clearAllMocks();
    // Stub ensureConnected to return our mock client with stubbed fetchOne
    vi.spyOn(realImapService as any, 'ensureConnected').mockResolvedValue(mockFetchClient);
    // Spy on appendMessage and getOriginalAttachments to track calls
    vi.spyOn(realImapService, 'appendMessage');
    vi.spyOn(realImapService, 'getOriginalAttachments');
    emailTools(
      realMockServer as any,
      realImapService as any,
      realAccountManager as any,
      realSmtpService as any,
    );
  });

  it('forward draft round-trip via real parser: HTML-only original survives', async () => {
    // Stub fetchOne to return synthetic HTML-only raw source
    mockFetchClient.fetchOne.mockResolvedValue({
      source: htmlOnlyRawSource,
      flags: ['\\Seen'],
    });

    await realSaveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      text: 'My forward',
      bcc: 'extra@example.com',
      from: 'alias@example.com',
      includeQuotedOriginal: true,
      includeAttachments: false,
    });

    // Verify appendMessage was called with Drafts
    expect(realImapService.appendMessage).toHaveBeenCalled();
    const appendCall = (realImapService.appendMessage as any).mock.calls[0];
    const rawMessage = appendCall[2] as Buffer;
    const rawString = rawMessage.toString();

    // Verify HTML-only content survives through real parser path
    expect(rawString).toContain('ORIGINAL_HTML_MARKER');
    expect(rawString).toContain('My forward');

    // Verify metadata preserved
    expect(rawString).toContain('From: alias@example.com');
    expect(rawString).toContain('To: friend@example.com');
    expect(rawString).toContain('Bcc: extra@example.com');
    expect(rawString).toContain('archive@example.com');

    // Verify via simpleParser
    const parsed = await simpleParser(rawMessage);
    expect(parsed.text).toContain('My forward');
    expect(parsed.text).toContain('ORIGINAL_HTML_MARKER');
  });

  it('forward draft round-trip via real parser: multipart HTML + attachments', async () => {
    // Synthetic raw multipart/mixed with HTML body + attachment
    const multipartRawSource = Buffer.from(`MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="boundary123"\r\nFrom: Alice <alice@example.org>\r\nTo: Me <me@example.com>\r\nSubject: Test with attachment\r\nDate: Wed, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <test@example.com>\r\n\r\n--boundary123\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>ORIGINAL_HTML_MARKER</p>\r\n\r\n--boundary123\r\nContent-Type: application/pdf; name="file.pdf"\r\nContent-Disposition: attachment; filename="file.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjMK\r\n--boundary123--\r\n`);

    // Stub fetchOne for multipart source - getOriginalAttachments will parse attachment from this
    mockFetchClient.fetchOne.mockResolvedValue({
      source: multipartRawSource,
      flags: ['\\Seen'],
    });

    await realSaveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      text: 'NEW_TEXT_MARKER',
      bcc: 'extra@example.com',
      includeQuotedOriginal: true,
      includeAttachments: true,
      attachments: [{ filename: 'new.txt', content: 'dmFuZ2Vy' }],
    });

    expect(realImapService.appendMessage).toHaveBeenCalled();
    expect(realImapService.getOriginalAttachments).toHaveBeenCalledWith('acc1', 'INBOX', 1);

    const appendCall = (realImapService.appendMessage as any).mock.calls[0];
    const rawMessage = appendCall[2] as Buffer;
    const rawString = rawMessage.toString();

    // Verify NEW_TEXT_MARKER appears in both text and HTML
    expect(rawString).toContain('NEW_TEXT_MARKER');
    expect(rawString).toContain('ORIGINAL_HTML_MARKER');

    // Verify via simpleParser
    const parsed = await simpleParser(rawMessage);
    expect(parsed.text).toContain('NEW_TEXT_MARKER');
    expect(parsed.text).toContain('ORIGINAL_HTML_MARKER');
    expect(parsed.html).toContain('NEW_TEXT_MARKER');

    // Verify attachments: original + caller
    expect(parsed.attachments).toHaveLength(2);
    const attachmentFilenames = parsed.attachments.map((a: any) => a.filename).sort();
    expect(attachmentFilenames).toEqual(['file.pdf', 'new.txt']);

    // Bcc should include both explicit and default
    expect(rawString).toContain('Bcc: extra@example.com');
    expect(rawString).toContain('archive@example.com');
  });

  it('forward draft round-trip via real parser: multipart/related inline images keep CID references', async () => {
    // Synthetic raw multipart/related: HTML body references an inline image by CID
    const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const relatedRawSource = Buffer.from(`MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="relboundary"; type="text/html"\r\nFrom: Alice <alice@example.org>\r\nTo: Me <me@example.com>\r\nSubject: Related image\r\nDate: Wed, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <rel@example.com>\r\n\r\n--relboundary\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>RELATED_MARKER <img src="cid:logo1"></p>\r\n\r\n--relboundary\r\nContent-Type: image/png\r\nContent-ID: <logo1>\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\n${imageBase64}\r\n--relboundary--\r\n`);

    mockFetchClient.fetchOne.mockResolvedValue({
      source: relatedRawSource,
      flags: ['\\Seen'],
    });

    await realSaveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      text: 'See pic',
      includeQuotedOriginal: true,
      includeAttachments: true,
    });

    expect(realImapService.appendMessage).toHaveBeenCalled();
    const appendCall = (realImapService.appendMessage as any).mock.calls[0];
    const rawMessage = appendCall[2] as Buffer;
    const rawString = rawMessage.toString();

    // The inline attachment keeps its Content-ID header
    expect(rawString).toContain('Content-ID: <logo1>');

    // Re-parse keeping CID links (like upstream's reply-draft quoting does)
    const parsed = await simpleParser(rawMessage, { keepCidLinks: true } as any);

    // The generated HTML keeps the CID reference; no data-URI duplication
    expect(parsed.html).toContain('cid:logo1');
    expect(parsed.html).not.toContain('data:image');

    // The plain-text part carries the content but no embedded base64 image data
    expect(parsed.text).toContain('RELATED_MARKER');
    expect(parsed.text).not.toContain('base64');

    // The inline attachment retains its content ID, disposition and content
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].cid).toBe('logo1');
    expect(parsed.attachments[0].contentDisposition).toBe('inline');
    expect(parsed.attachments[0].content).toEqual(Buffer.from(imageBase64, 'base64'));
  });

  it('forward draft round-trip via real parser: image-only original keeps its HTML quote and CID reference', async () => {
    // Image-only HTML: stripping tags leaves no visible text, but the genuine
    // htmlContent must still be preferred over the synthesized textAsHtml.
    const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const imageOnlyRawSource = Buffer.from(`MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="relboundary"; type="text/html"\r\nFrom: Alice <alice@example.org>\r\nTo: Me <me@example.com>\r\nSubject: Image only\r\nDate: Wed, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <imgonly@example.com>\r\n\r\n--relboundary\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p><img src="cid:logo1"></p>\r\n\r\n--relboundary\r\nContent-Type: image/png\r\nContent-ID: <logo1>\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\n${imageBase64}\r\n--relboundary--\r\n`);

    mockFetchClient.fetchOne.mockResolvedValue({
      source: imageOnlyRawSource,
      flags: ['\\Seen'],
    });

    await realSaveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      text: 'See pic',
      includeQuotedOriginal: true,
      includeAttachments: true,
    });

    expect(realImapService.appendMessage).toHaveBeenCalled();
    const appendCall = (realImapService.appendMessage as any).mock.calls[0];
    const rawMessage = appendCall[2] as Buffer;
    const rawString = rawMessage.toString();

    // The inline attachment is forwarded with its Content-ID
    expect(rawString).toContain('Content-ID: <logo1>');

    // Re-parse keeping CID links: the HTML quote with the image survives
    const parsed = await simpleParser(rawMessage, { keepCidLinks: true } as any);
    expect(parsed.html).toContain('<img');
    expect(parsed.html).toContain('cid:logo1');
    expect(parsed.html).not.toContain('data:image');

    // The inline attachment retains its content ID and content
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].cid).toBe('logo1');
    expect(parsed.attachments[0].content).toEqual(Buffer.from(imageBase64, 'base64'));
  });

  it.each([0, -1, 1.5, NaN, 0x100000000])('rejects uid %j before reading or writing any mailbox', async (uid) => {
    await expect(saveForwardDraftHandler({ accountId: 'acc1', folder: 'INBOX', uid, to: 'friend@example.com', text: 'Hi' }))
      .rejects.toThrow(/Invalid uid/);
    expect(mockImapService.getEmailContentForDraft).not.toHaveBeenCalled();
    expect(mockImapService.appendMessage).not.toHaveBeenCalled();
  });

  it('surfaces refused HTML conversion as a clear error and appends no draft (caller HTML and HTML-only original)', async () => {
    const deepHtml = '<div>'.repeat(5000) + 'Deep content' + '</div>'.repeat(5000);
    const refusalMessage = /HTML to plain-text conversion refused: HTML nested deeper than 1000 levels/;

    // Caller-supplied HTML path: deriving the text/plain part from `html` is refused
    await expect(saveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      html: deepHtml,
      includeQuotedOriginal: false,
    })).rejects.toThrow(refusalMessage);
    expect(mockSmtpService.composeRaw).not.toHaveBeenCalled();
    expect(mockImapService.appendMessage).not.toHaveBeenCalled();

    // HTML-only original path: deriving the quoted plain text is refused
    mockImapService.getEmailContentForDraft.mockResolvedValueOnce({
      ...mockOriginalEmail,
      headers: { 'content-type': 'text/html' },
      textContent: undefined,
      htmlContent: deepHtml,
      textAsHtml: undefined,
    });
    await expect(saveForwardDraftHandler({
      accountId: 'acc1',
      folder: 'INBOX',
      uid: 1,
      to: 'friend@example.com',
      text: 'See below',
      includeQuotedOriginal: true,
      includeAttachments: false,
    })).rejects.toThrow(refusalMessage);
    expect(mockSmtpService.composeRaw).not.toHaveBeenCalled();
    expect(mockImapService.appendMessage).not.toHaveBeenCalled();
  });
});
