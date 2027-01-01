import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AccountManager } from '../services/account-manager.js';
import type { ImapService } from '../services/imap-service.js';
import { DraftService } from '../services/draft-service.js';

export const draftReferenceSchema = z.object({
  accountId: z.string().min(1).describe('Account ID returned by list drafts; never substitute a different account.'),
  mailbox: z.string().min(1).describe('Exact mailbox name returned with this draft.'),
  uid: z.number().int().positive().describe('IMAP UID, not a message sequence number.'),
  uidValidity: z.string().regex(/^\d+$/).describe('UIDVALIDITY returned with this draft, as a decimal string.'),
  messageId: z.string().nullable().describe('Exact RFC Message-ID returned with the draft; null when absent.'),
}).describe('Complete saved draft reference returned by list/read. All fields must match.');

export function draftTools(server: McpServer, imap: ImapService, accounts: AccountManager, service = new DraftService()) {
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });
  async function account(id: string) {
    const found = await accounts.getAccount(id);
    if (!found || found.id !== id) throw new Error('Draft account not found');
    return found;
  }
  server.registerTool('imap_list_drafts', {
    description: 'List active drafts with stable account/mailbox/UID/UIDVALIDITY/Message-ID references and content hashes. Does not mark messages read.',
    inputSchema: {
      accountId: z.string().describe('Account ID from imap_list_accounts.'),
      mailbox: z.string().optional().describe('Exact Drafts mailbox; defaults to special-use Drafts detection.'),
      limit: z.number().int().min(1).max(100).default(50).describe('Maximum newest drafts to return (1–100).'),
    },
  }, async ({ accountId, mailbox, limit }) => {
    const selected = await account(accountId);
    const folder = mailbox ?? await imap.findDraftsFolder(accountId);
    if (!folder) throw new Error('No Drafts mailbox found; provide mailbox');
    return result(await service.list(selected, folder, limit));
  });
  server.registerTool('imap_read_draft', {
    description: 'Read an exact saved draft for review, including recipients, bodies, attachment metadata, raw MIME base64, contentHash, and current accountDefaultBcc (applied by the send workflow). No Seen flag changes.',
    inputSchema: { draft: draftReferenceSchema },
  }, async ({ draft }) => { const selected = await account(draft.accountId); return result({ ...await service.read(selected, draft), accountDefaultBcc: selected.defaultBcc ?? null }); });
}
