import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AccountManager } from '../services/account-manager.js';
import type { ImapService } from '../services/imap-service.js';
import type { SmtpService } from '../services/smtp-service.js';
import { DraftWorkflowService } from '../services/draft-workflow.js';
import { draftReferenceSchema } from './draft-tools.js';
import { DraftReconciliationService } from '../services/draft-reconciliation.js';

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/).describe('SHA-256 contentHash from the last reviewed draft; rejects changed content.');

export function draftWorkflowTools(server: McpServer, imap: ImapService, accounts: AccountManager, smtp: SmtpService, service = new DraftWorkflowService(smtp, imap)) {
  const reconciliation = new DraftReconciliationService(service.journal);
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });
  async function account(id: string) {
    const found = await accounts.getAccount(id);
    if (!found || found.id !== id) throw new Error('Draft account not found');
    return found;
  }
  server.registerTool('imap_update_draft', {
    description: 'Update reviewed draft fields with required version check. Preserves attachments/inline images and threading. Appends replacement, then removes Draft flag from exact original (retained, never expunged). Use returned replacement reference and review again. Omitted fields remain unchanged; empty recipient arrays clear recipients.',
    inputSchema: {
      draft: draftReferenceSchema, contentHash: hashSchema,
      patch: z.object({
        subject: z.string().optional().describe('New subject; omitted preserves existing subject.'),
        text: z.string().optional().describe('New text/plain body; omitted preserves existing text.'),
        html: z.string().optional().describe('New HTML body; omitted preserves existing HTML and inline images.'),
        to: z.array(z.string()).optional().describe('Replacement To recipients; omitted preserves existing recipients.'),
        cc: z.array(z.string()).optional().describe('Replacement Cc recipients; empty array clears Cc.'),
        bcc: z.array(z.string()).optional().describe('Replacement Bcc recipients; empty array clears Bcc. Account defaults are not reapplied.'),
      }).strict().refine(p => Object.keys(p).length > 0, 'At least one patch field required').describe('Fields to replace; attachments and thread headers are preserved.'),
    },
  }, async ({ draft, contentHash, patch }) => result(await service.update(await account(draft.accountId), draft, contentHash, patch)));
  server.registerTool('imap_send_draft', {
    description: 'Send the exact reviewed saved MIME using its original recipients, attachments, inline images and threading. Requires contentHash. Durably records attempt before SMTP submission; never retries an unreleased attempt. SMTP cannot guarantee exactly-once delivery. Only after confirmed acceptance removes Draft flag (no deletion). Bcc (including current account defaultBcc) is envelope-only on wire.',
    inputSchema: { draft: draftReferenceSchema, contentHash: hashSchema },
  }, async ({ draft, contentHash }) => result(await service.send(await account(draft.accountId), draft, contentHash)));
  server.registerTool('imap_get_draft_send_attempt', {
    description: 'Read local durable send-attempt status by original draft reference, including Message-ID for manual Sent/provider-log reconciliation. Does not retry SMTP or change status.',
    inputSchema: { draft: draftReferenceSchema },
  }, async ({ draft }) => { await account(draft.accountId); return result({ attempt: await service.journal.get(draft) }); });
  server.registerTool('imap_release_failed_draft_attempt', {
    description: 'Explicitly release only an exact local failed pre-submission attempt with no delivery evidence. Archives the prior record; never sends, changes a mailbox, or releases prepared/partial/uncertain/confirmed attempts. Review the current draft before a new send.',
    inputSchema: { draft: draftReferenceSchema, contentHash: hashSchema },
  }, async ({ draft, contentHash }) => { await account(draft.accountId); return result(await service.journal.releaseFailed(draft, contentHash)); });
  const mailboxOverrides = {
    draftsMailbox: z.string().optional().describe('Exact Drafts mailbox; defaults to special-use detection.'),
    sentMailbox: z.string().optional().describe('Exact Sent mailbox; defaults to the account setting, then special-use detection.'),
    allMailMailbox: z.string().optional().describe('Exact All Mail mailbox; defaults to special-use detection. Required for Gmail.'),
  };
  server.registerTool('imap_reconcile_drafts', {
    description: 'Dry run. Classifies everything in Drafts against Sent, All Mail and the local send journal: unsent_draft, held, shared_sent_draft, sent_residual_flag, separate_sent_copy, sent_unverified, retired or uncertain. Read-only: changes no mailbox or journal, sets no Seen flag. Use before imap_clear_sent_draft_status.',
    inputSchema: {
      accountId: z.string().describe('Account ID from imap_list_accounts.'),
      ...mailboxOverrides,
      limit: z.number().int().min(1).max(500).default(100).describe('Maximum newest Drafts messages to scan (1–500).'),
    },
  }, async ({ accountId, limit, ...overrides }) => result(await reconciliation.reconcile(await account(accountId), overrides, limit)));
  // Off unless explicitly enabled: it writes to the mailbox and needs a live provider test first.
  if (!['1', 'true', 'yes', 'on'].includes((process.env.IMAP_MCP_ENABLE_DRAFT_CLEANUP ?? '').trim().toLowerCase())) return;
  server.registerTool('imap_clear_sent_draft_status', {
    description: 'Removes only Draft status from ONE message that imap_reconcile_drafts classified as shared_sent_draft or sent_residual_flag, then reads back Sent, All Mail, labels, flags and content. Refuses unsent drafts, holds and uncertain evidence. Never deletes, moves, expunges or sends. Idempotent: an unverified earlier attempt is only re-read, never repeated. On ordinary IMAP the message stays in the Drafts folder without the flag.',
    inputSchema: { draft: draftReferenceSchema, contentHash: hashSchema, ...mailboxOverrides },
  }, async ({ draft, contentHash, ...overrides }) => result(await reconciliation.clearStatus(await account(draft.accountId), draft, contentHash, overrides)));
}
