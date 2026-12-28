import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { simpleParser } from 'mailparser';
import { assertTimeZone, buildQuotedReply, bodyInner, headStyles, referencedCids, displayAddress, formatSent, isValidUid, newMessageText } from '../src/utils/reply-quote.js';
import { emailTools } from '../src/tools/email-tools.js';
import { registerTools, READ_ONLY_TOOLS } from '../src/tools/index.js';
import { SmtpService } from '../src/services/smtp-service.js';

const OUTLOOK_HTML =
  '<html><head><meta charset="us-ascii"><style><!-- p.MsoNormal{margin:0in;font-family:"Aptos"} --></style></head>' +
  '<body lang=EN-US><div class=WordSection1><p class=MsoNormal>Hey Stavros,</p><ol><li>One</li><li>Two</li></ol>' +
  '<p><a href="https://form.example/agent">Agent form</a></p><img src="cid:image001.png@01DD782E.C3317510" alt="logo">' +
  '<img src="cid:logo2@x">' + '<p>' + 'x'.repeat(130_000) + '</p></div></body></html>';

describe('reply-quote helpers', () => {
  it('takes the original body and keeps its head styles', () => {
    expect(bodyInner(OUTLOOK_HTML).startsWith('<div class=WordSection1>')).toBe(true);
    expect(headStyles(OUTLOOK_HTML)).toContain('p.MsoNormal');
    expect(bodyInner('<p>no body tag</p>')).toBe('<p>no body tag</p>');
  });

  it('finds the cid: links the HTML uses', () => {
    const cids = referencedCids(OUTLOOK_HTML);
    expect([...cids]).toEqual(['image001.png@01dd782e.c3317510', 'logo2@x']);
  });

  it('shows addresses like Outlook and formats the Sent line', () => {
    expect(displayAddress('"processingsupport" <ps@example.com>')).toBe('processingsupport <ps@example.com>');
    expect(formatSent(new Date('2026-11-20T17:20:56Z'), 'America/New_York')).toBe('Friday, November 20, 2026 12:20 PM');
  });

  it('builds new message + Outlook header + the original formatted body, with escaping, for a 130 KB thread', () => {
    const { html, text } = buildQuotedReply({
      newHtml: '<p>Hi Matthew,</p>',
      newText: 'Hi Matthew,',
      timeZone: 'America/New_York',
      original: {
        from: '"processingsupport" <ps@example.com>',
        to: ['Andres <a@example.com>', 'me@example.com'],
        cc: ['Evan <e@example.com>'],
        date: new Date('2026-11-20T17:20:56Z'),
        subject: 'Re: <script> & $1.00',
        html: OUTLOOK_HTML,
        text: 'Hey Stavros,',
      },
    });
    expect(html.indexOf('<p>Hi Matthew,</p>')).toBeLessThan(html.indexOf('<b>From:</b>'));
    expect(html).toContain('<b>From:</b> processingsupport &lt;ps@example.com&gt;');
    expect(html).toContain('<b>Cc:</b> Evan &lt;e@example.com&gt;');
    expect(html).toContain('<b>Subject:</b> Re: &lt;script&gt; &amp; $1.00');
    expect(html).toContain('<ol><li>One</li><li>Two</li></ol>');
    expect(html).toContain('href="https://form.example/agent"');
    expect(html).toContain('src="cid:image001.png@01DD782E.C3317510"');
    expect(html).toContain('p.MsoNormal');
    expect(html.length).toBeGreaterThan(130_000);
    expect(text).toMatch(/^Hi Matthew,\n\n_{32}\nFrom: processingsupport <ps@example.com>\nSent: Friday, November 20, 2026 12:20 PM\nTo: Andres <a@example.com>; me@example.com\nCc: Evan <e@example.com>\nSubject: Re: <script> & \$1\.00\n\nHey Stavros,$/);
  });

  it('quotes a plain-text original safely when it has no HTML', () => {
    const { html } = buildQuotedReply({ newText: 'Thanks', original: { from: 'a@x.com', to: ['b@x.com'], subject: 'S', text: '<b>not html</b>' } });
    expect(html).toContain('&lt;b&gt;not html&lt;/b&gt;');
    expect(html).not.toContain('<b>not html</b>');
  });
});

describe('imap_save_reply_draft', () => {
  const handlers: Record<string, Function> = {};
  const mockServer = { registerTool: vi.fn((name: string, _s: any, h: Function) => { handlers[name] = h; }) };
  const account: any = { id: 'acc1', email: 'me@example.com', user: 'me@example.com', saveToSent: false };
  const originalEmail = {
    from: '"processingsupport" <ps@example.com>',
    to: ['ps@example.com', 'Andres <a@example.com>', 'me@example.com'],
    cc: ['Evan <e@example.com>'],
    subject: 'Re: [SoftTouch] webhook',
    messageId: '<orig@example.com>',
    references: ['<first@example.com>'],
    date: new Date('2026-11-20T17:20:56Z'),
    textContent: 'Hey Stavros,',
  };
  const mockImapService = {
    getEmailContent: vi.fn(async () => originalEmail),
    getReplyQuoteSource: vi.fn(async () => ({
      html: OUTLOOK_HTML,
      text: 'Hey Stavros,',
      date: new Date('2026-11-20T17:20:56Z'),
      inline: [
        { cid: 'image001.png@01DD782E.C3317510', content: Buffer.from('png1'), contentType: 'image/png', filename: 'image001.png' },
        { cid: 'logo2@x', content: Buffer.from('png2'), contentType: 'image/png', filename: 'logo2.png' },
        { cid: 'unused@x', content: Buffer.from('zip'), contentType: 'application/zip', filename: 'report.zip' },
      ],
    })),
    findDraftsFolder: vi.fn(async () => 'Drafts'),
    appendMessage: vi.fn(async () => true),
  };
  const mockSmtpService = { composeRaw: vi.fn(async () => Buffer.from('raw')), sendEmail: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    emailTools(mockServer as any, mockImapService as any,
      { resolveAccountId: (id: string) => id, getAccount: vi.fn(async () => account) } as any, mockSmtpService as any);
  });

  it('saves a reply-all draft with the quoted thread and re-attached inline images, and never sends', async () => {
    const res = await handlers.imap_save_reply_draft({
      accountId: 'acc1', folder: 'INBOX', uid: 7182, replyAll: true, quoteOriginal: true,
      html: '<p>Hi Matthew,</p>', text: 'Hi Matthew,', timeZone: 'America/New_York',
    });
    const c = mockSmtpService.composeRaw.mock.calls.at(-1)?.[1];
    expect(mockSmtpService.sendEmail).not.toHaveBeenCalled();
    expect(mockImapService.appendMessage).toHaveBeenCalledWith('acc1', 'Drafts', expect.anything(), ['\\Draft', '\\Seen']);
    expect(c.to).toEqual(['"processingsupport" <ps@example.com>', 'Andres <a@example.com>']);
    expect(c.cc).toEqual(['Evan <e@example.com>']);
    expect(c.subject).toBe('Re: [SoftTouch] webhook');
    expect(c.inReplyTo).toBe('<orig@example.com>');
    expect(c.html).toContain('<b>Sent:</b> Friday, November 20, 2026 12:20 PM');
    expect(c.html.length).toBeGreaterThan(130_000);
    expect(c.attachments.map((a: any) => [a.cid, a.contentDisposition])).toEqual([
      ['image001.png@01DD782E.C3317510', 'inline'], ['logo2@x', 'inline'],
    ]);
    expect(JSON.parse(res.content[0].text)).toMatchObject({ success: true, inlineImages: 2, quoted: true });
  });

  it('adds "Re:" to a subject without one, and can skip the quote', async () => {
    mockImapService.getEmailContent.mockResolvedValueOnce({ ...originalEmail, subject: 'Question' });
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 1, replyAll: false, quoteOriginal: false, text: 'Hi' });
    const c = mockSmtpService.composeRaw.mock.calls.at(-1)?.[1];
    expect(c.subject).toBe('Re: Question');
    expect(c.to).toEqual(['"processingsupport" <ps@example.com>']);
    expect(c.html).toBeUndefined();
    expect(mockImapService.getReplyQuoteSource).not.toHaveBeenCalled();
  });

  it('refuses an empty reply', async () => {
    await expect(handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 1, replyAll: true, quoteOriginal: true }))
      .rejects.toThrow('Pass html and/or text');
  });
});

// ---------------------------------------------------------------------------
// PR #235 review fixes
// ---------------------------------------------------------------------------

const syntheticOriginal = { from: 'old@example.com', to: ['me@example.com'], subject: 'Synthetic', text: 'Old synthetic message' };

describe('text alternative for an HTML-only reply', () => {
  it('generates the new reply text from the HTML when no text is given', () => {
    const { text, html } = buildQuotedReply({ newHtml: '<p>New synthetic reply</p>', original: syntheticOriginal });
    expect(html).toContain('New synthetic reply');
    expect(text.startsWith('New synthetic reply')).toBe(true);
    expect(text).toContain('Old synthetic message');
  });

  it('keeps the caller text when both are given', () => {
    const { text } = buildQuotedReply({ newHtml: '<p>HTML version</p>', newText: 'Text version', original: syntheticOriginal });
    expect(text.startsWith('Text version')).toBe(true);
    expect(text).not.toContain('HTML version');
  });

  it('newMessageText falls back to HTML for empty text and returns "" for neither', () => {
    expect(newMessageText('<p>Hello <b>there</b></p>', '')).toContain('Hello');
    expect(newMessageText(undefined, undefined)).toBe('');
  });
});

describe('referencedCids with malformed escapes', () => {
  it('does not throw and keeps valid references matching', () => {
    const html = '<img src="cid:good%40x"><img src="cid:bad%E0%A4%A"><img src="cid:%zz"><img src="CID:Plain@Y">';
    const cids = referencedCids(html);
    expect(cids.has('good@x')).toBe(true);
    expect(cids.has('plain@y')).toBe(true);
    expect(cids.has('bad%e0%a4%a')).toBe(true); // kept as written
    expect(cids.has('%zz')).toBe(true);
  });

  it('decodes a fully valid reference the same as before', () => {
    expect([...referencedCids('<img src="cid:image001.png%4001DD782E.C3317510">')]).toEqual(['image001.png@01dd782e.c3317510']);
  });
});

describe('isValidUid', () => {
  it.each([1, 7182, 0xffffffff])('accepts %d', (uid) => expect(isValidUid(uid)).toBe(true));
  it.each([0, -1, 1.5, NaN, Infinity, 0x100000000, '12', null, undefined])('rejects %j', (uid) => expect(isValidUid(uid)).toBe(false));
});

describe('imap_save_reply_draft composed MIME and input checks', () => {
  const account: any = { id: 'acc1', name: 'Test', host: 'imap.example.com', port: 993, user: 'me@example.com', password: 'pw', tls: true, email: 'me@example.com', saveToSent: false };
  const originalEmail = {
    from: 'Old Sender <old@example.com>', to: ['me@example.com'], cc: [],
    subject: 'Synthetic', messageId: '<orig@example.com>', references: [], date: new Date('2026-11-20T17:20:56Z'),
    textContent: 'Old synthetic message',
  };
  let handlers: Record<string, Function>;
  let imap: any;
  let schemas: Record<string, any>;

  beforeEach(() => {
    handlers = {};
    schemas = {};
    imap = {
      getEmailContent: vi.fn(async () => originalEmail),
      getReplyQuoteSource: vi.fn(async () => ({
        html: '<html><body><p>Old synthetic message</p><img src="cid:logo%40x"><img src="cid:broken%E0%A4%A"></body></html>',
        text: 'Old synthetic message',
        date: originalEmail.date,
        inline: [
          { cid: 'logo@x', content: Buffer.from('png'), contentType: 'image/png', filename: 'logo.png' },
          { cid: 'other@x', content: Buffer.from('png'), contentType: 'image/png', filename: 'other.png' },
        ],
      })),
      findDraftsFolder: vi.fn(async () => 'Drafts'),
      appendMessage: vi.fn(async () => true),
    };
    const server = { registerTool: (name: string, s: any, h: Function) => { handlers[name] = h; schemas[name] = s; } };
    emailTools(server as any, imap, { resolveAccountId: (id: string) => id, getAccount: vi.fn(async () => account) } as any, new SmtpService());
  });

  const appendedMail = async () => simpleParser(imap.appendMessage.mock.calls.at(-1)[2]);

  it('puts an HTML-only reply into the text part of the real composed message', async () => {
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: true, quoteOriginal: true, html: '<p>New synthetic reply</p>' });
    const mail = await appendedMail();
    expect(mail.text).toContain('New synthetic reply');
    expect(mail.text).toContain('Old synthetic message');
    expect(mail.html).toContain('New synthetic reply');
  });

  it('also writes a text part when the quote is skipped', async () => {
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: true, quoteOriginal: false, html: '<p>Only HTML</p>' });
    const mail = await appendedMail();
    expect(mail.text).toContain('Only HTML');
  });

  it('saves the draft even when the original has a malformed cid: reference, keeping the valid image', async () => {
    const res = await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: true, quoteOriginal: true, text: 'Hi' });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ success: true, inlineImages: 1 });
    const mail = await appendedMail();
    expect(mail.attachments.map((a: any) => a.contentId)).toEqual(['<logo@x>']);
  });

  it.each([0, -1, 1.5, NaN, 0x100000000])('rejects uid %j before reading or writing any mailbox', async (uid) => {
    await expect(handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid, replyAll: true, quoteOriginal: true, text: 'Hi' }))
      .rejects.toThrow(/Invalid uid/);
    expect(imap.getEmailContent).not.toHaveBeenCalled();
    expect(imap.getReplyQuoteSource).not.toHaveBeenCalled();
    expect(imap.appendMessage).not.toHaveBeenCalled();
  });

  it.each(['Re: Budget', 'RE: Budget', 're:Budget', 'RE : Budget', 'AW: Budget', 'aw:Budget'])('keeps the subject %j as it is (shared replySubject helper)', async (subject) => {
    imap.getEmailContent.mockResolvedValueOnce({ ...originalEmail, subject });
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: false, quoteOriginal: false, text: 'Hi' });
    expect((await appendedMail()).subject).toBe(subject);
  });

  it('does not treat a forward prefix as a reply prefix', async () => {
    imap.getEmailContent.mockResolvedValueOnce({ ...originalEmail, subject: 'Fwd: Budget' });
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: false, quoteOriginal: false, text: 'Hi' });
    expect((await appendedMail()).subject).toBe('Re: Fwd: Budget');
  });

  it('defaults replyAll to false in the schema, like imap_reply_to_email', () => {
    const replyAll = schemas.imap_save_reply_draft.inputSchema.replyAll;
    expect(replyAll.parse(undefined)).toBe(false);
    expect(schemas.imap_reply_to_email.inputSchema.replyAll.parse(undefined)).toBe(false);
  });

  it('replies only to the sender unless replyAll is set', async () => {
    const thread = { ...originalEmail, to: ['me@example.com', 'Peer <peer@example.com>'], cc: ['Boss <boss@example.com>'] };
    imap.getEmailContent.mockResolvedValue(thread);
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: false, quoteOriginal: false, text: 'Hi' });
    let mail = await appendedMail();
    expect(mail.to?.value.map((a: any) => a.address)).toEqual(['old@example.com']);
    expect(mail.cc).toBeUndefined();
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: true, quoteOriginal: false, text: 'Hi' });
    mail = await appendedMail();
    expect(mail.to?.value.map((a: any) => a.address)).toEqual(['old@example.com', 'peer@example.com']);
    expect(mail.cc?.value.map((a: any) => a.address)).toEqual(['boss@example.com']);
  });

  it.each(['Mars/Olympus', 'EST5EDT4', 'America/New York', 'x'.repeat(200)])('rejects the unknown timeZone %j with a clear error before reading or writing any mailbox', async (timeZone) => {
    const call = handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: false, quoteOriginal: true, text: 'Hi', timeZone });
    await expect(call).rejects.toThrow(/Invalid timeZone .*IANA time zone name/);
    await expect(call).rejects.not.toBeInstanceOf(RangeError);
    expect(imap.getEmailContent).not.toHaveBeenCalled();
    expect(imap.getReplyQuoteSource).not.toHaveBeenCalled();
    expect(imap.appendMessage).not.toHaveBeenCalled();
  });

  it('accepts a valid timeZone, and none at all', async () => {
    expect(() => assertTimeZone('Europe/Athens')).not.toThrow();
    expect(() => assertTimeZone('UTC')).not.toThrow();
    expect(() => assertTimeZone(undefined)).not.toThrow();
    expect(() => formatSent(new Date('2026-11-20T17:20:56Z'), 'Mars/Olympus')).toThrow(/Invalid timeZone "Mars\/Olympus"/);
    await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 5, replyAll: false, quoteOriginal: true, text: 'Hi', timeZone: 'Europe/Athens' });
    expect((await appendedMail()).html).toContain('<b>Sent:</b> Friday, November 20, 2026 7:20 PM');
  });

  it('declares uid as a positive whole number in the schema', () => {
    const uid = schemas.imap_save_reply_draft.inputSchema.uid;
    expect(uid.safeParse('7182').success).toBe(true);
    for (const bad of [0, -3, 2.5, 'abc', 0x100000000]) expect(uid.safeParse(bad).success).toBe(false);
  });
});

describe('imap_save_reply_draft access gating (through registerTools)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ['IMAP_MCP_ENABLED_TOOLS', 'IMAP_MCP_READ_ONLY']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  function register(env: Record<string, string | undefined>) {
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    const handlers: Record<string, Function> = {};
    const server = { registerTool: (name: string, _s: any, h: Function) => { handlers[name] = h; } };
    const imap: any = {
      getEmailContent: vi.fn(async () => ({ from: 'a@example.com', to: ['me@example.com'], cc: [], subject: 'S', messageId: '<m@x>', references: [], textContent: 'old' })),
      getReplyQuoteSource: vi.fn(async () => ({ html: undefined, text: 'old', inline: [] })),
      findDraftsFolder: vi.fn(async () => 'Drafts'),
      appendMessage: vi.fn(async () => true),
    };
    const account = { id: 'acc1', email: 'me@example.com', user: 'me@example.com', host: 'h', port: 993, password: 'p', tls: true, name: 'n' };
    const accounts: any = { resolveAccountId: (id: string) => id, getAccount: vi.fn(async () => account) };
    registerTools(server as any, imap, accounts, new SmtpService(), {} as any);
    return { handlers, imap };
  }

  it('is a write tool: not in READ_ONLY_TOOLS and not registered in read-only mode', () => {
    expect(READ_ONLY_TOOLS).not.toContain('imap_save_reply_draft');
    expect(register({ IMAP_MCP_READ_ONLY: 'true', IMAP_MCP_ENABLED_TOOLS: undefined }).handlers.imap_save_reply_draft).toBeUndefined();
  });

  it('is not registered when an allowlist leaves it out', () => {
    expect(register({ IMAP_MCP_ENABLED_TOOLS: 'imap_save_draft,imap_get_email', IMAP_MCP_READ_ONLY: undefined }).handlers.imap_save_reply_draft).toBeUndefined();
  });

  it('works end to end when the allowlist names it, and only saves a draft', async () => {
    const { handlers, imap } = register({ IMAP_MCP_ENABLED_TOOLS: 'save_reply_draft', IMAP_MCP_READ_ONLY: undefined });
    expect(Object.keys(handlers)).toEqual(['imap_save_reply_draft']);
    const res = await handlers.imap_save_reply_draft({ accountId: 'acc1', folder: 'INBOX', uid: 9, replyAll: true, quoteOriginal: true, html: '<p>Gated reply</p>' });
    expect(JSON.parse(res.content[0].text).success).toBe(true);
    expect(imap.appendMessage).toHaveBeenCalledWith('acc1', 'Drafts', expect.any(Buffer), ['\\Draft', '\\Seen']);
    const mail = await simpleParser(imap.appendMessage.mock.calls[0][2]);
    expect(mail.text).toContain('Gated reply');
  });
});
