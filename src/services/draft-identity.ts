import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';

export interface DraftReference {
  accountId: string;
  mailbox: string;
  uid: number;
  uidValidity: string;
  messageId: string | null;
}
export const draftHash = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
export async function draftIdentity(accountId: string, mailbox: string, uid: number, uidValidity: string, raw: Buffer) {
  const parsed = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
  return { draft: { accountId, mailbox, uid, uidValidity, messageId: parsed.messageId ?? null }, contentHash: draftHash(raw) };
}
