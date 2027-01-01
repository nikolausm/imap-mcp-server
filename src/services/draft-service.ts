import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { ImapAccount } from '../types/index.js';
import { draftIdentity, type DraftReference } from './draft-identity.js';
import { assertCredentialsResolved } from '../utils/env-credentials.js';

export class DraftService {
  constructor(
    private clientFactory = (account: ImapAccount) => new ImapFlow({
      host: account.host, port: account.port, secure: account.tls,
      tls: { host: account.host },
      ...(account.allowStartTLS === false ? { doSTARTTLS: false } : {}),
      auth: { user: account.user, pass: account.password, loginMethod: account.loginMethod }, logger: false,
    }),
  ) {}

  // Dedicated connection: legacy pooled operations can SELECT without acquiring locks.
  private async session<T>(account: ImapAccount, mailbox: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    assertCredentialsResolved(account, 'imap');
    const client = this.clientFactory(account);
    client.on('error', () => {}); // never log raw server errors or message content
    try {
      await client.connect();
      const lock = await client.getMailboxLock(mailbox, { readOnly: true });
      try { return await fn(client); } finally { lock.release(); }
    } finally { try { await client.logout(); } catch { client.close(); } }
  }
  private checkAccount(account: ImapAccount, ref: DraftReference) {
    if (account.id !== ref.accountId) throw new Error('Draft accountId does not match selected account');
  }
  private async snapshot(client: ImapFlow, ref: DraftReference) {
    if (!client.mailbox || String(client.mailbox.uidValidity) !== ref.uidValidity) throw new Error('Draft UIDVALIDITY changed; list drafts again');
    const message = await client.fetchOne(ref.uid, { source: true, flags: true }, { uid: true });
    if (!message || !message.source || !message.flags?.has('\\Draft') || message.flags.has('\\Deleted')) throw new Error('Draft is missing or no longer active');
    const result = await draftIdentity(ref.accountId, ref.mailbox, ref.uid, ref.uidValidity, message.source);
    if (result.draft.messageId !== ref.messageId) throw new Error('Draft Message-ID changed');
    return { ...result, raw: message.source };
  }
  async list(account: ImapAccount, mailbox: string, limit = 50) {
    return this.session(account, mailbox, async client => {
      if (!client.mailbox) throw new Error('Drafts mailbox not selected');
      const ids = await client.search({ draft: true, deleted: false }, { uid: true });
      const results = [];
      for (const uid of (ids || []).slice(-limit).reverse()) {
        const message = await client.fetchOne(uid, { source: true, flags: true }, { uid: true });
        if (!message || !message.source || !message.flags?.has('\\Draft') || message.flags.has('\\Deleted')) continue;
        const parsed = await simpleParser(message.source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
        results.push({ ...await draftIdentity(account.id, mailbox, uid, String(client.mailbox.uidValidity), message.source), subject: parsed.subject ?? '', to: parsed.to, date: parsed.date });
      }
      return { drafts: results, total: (ids || []).length, limit };
    });
  }
  async read(account: ImapAccount, ref: DraftReference) {
    this.checkAccount(account, ref);
    return this.session(account, ref.mailbox, async client => {
      const saved = await this.snapshot(client, ref);
      const parsed = await simpleParser(saved.raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
      return { draft: saved.draft, contentHash: saved.contentHash, rawMimeBase64: saved.raw.toString('base64'), subject: parsed.subject, from: parsed.from, to: parsed.to, cc: parsed.cc, bcc: parsed.bcc, text: parsed.text, html: parsed.html, inReplyTo: parsed.inReplyTo, references: parsed.references, attachments: parsed.attachments.map(a => ({ filename: a.filename, contentType: a.contentType, cid: a.cid, size: a.size })) };
    });
  }
}
