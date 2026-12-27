import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ImapService } from '../services/imap-service.js';
import { AccountManager } from '../services/account-manager.js';
import { parseSerializedArray } from '../utils/array-input.js';
import { checkedAdd, DecodeBudget, DMARC_LIMITS, extractDmarcXml, parseDmarcXml, type DmarcRecord, type DmarcReport } from '../utils/dmarc.js';
import { z } from 'zod';

const accountSelector = {
  accountId: z.string().optional().describe('Account ID (from imap_list_accounts). Optional if accountName is given or only one account is configured.'),
  accountName: z.string().optional().describe('Account name instead of accountId. Optional if accountId is given or only one account is configured.'),
};

const uidList = (description: string) =>
  z.preprocess(
    value => parseSerializedArray(value, 'uid'),
    z.union([z.coerce.number(), z.array(z.coerce.number())])
  ).describe(description);

/** Per-request caps on work and output, beyond the decode limits in DMARC_LIMITS. */
export const DMARC_TOOL_LIMITS = {
  maxUidsPerCall: 50,
  maxRecordsReturned: 500,
} as const;

const isIssue = (r: DmarcRecord) => r.dmarc === 'fail' || r.dkim !== 'pass' || r.spf !== 'pass';

export function dmarcTools(
  server: McpServer,
  imapService: ImapService,
  accountManager: AccountManager
): void {
  server.registerTool('imap_get_dmarc_report', {
    description: 'Decode DMARC aggregate (RUA) report emails — the ones from noreply-dmarc-support@google.com, dmarcreport@microsoft.com, Yahoo and others, with a .zip/.xml.gz/.xml attachment — and return a pass/fail summary instead of raw XML. Pass one uid or an array of uids from the same folder. For each report: reporting org, date range, published policy, message totals (DMARC pass/fail, aligned DKIM and SPF failures) and, by default, only the records that need attention (any failure). The top-level `issues` list groups every failing source IP across all reports. Use this before filing or deleting DMARC reports to check for failures or unknown senders. Read-only: nothing in the mailbox is changed, and no network requests are made other than IMAP. Limits: up to ' + DMARC_TOOL_LIMITS.maxUidsPerCall + ' emails per call; each email up to ' + DMARC_LIMITS.maxMessageBytes + ' bytes (checked before download) and ' + DMARC_LIMITS.maxAttachmentsPerMessage + ' attachments, ' + DMARC_LIMITS.maxTotalMessageBytes + ' bytes of mail per call; each attachment up to ' + DMARC_LIMITS.maxAttachmentBytes + ' bytes and ' + DMARC_LIMITS.maxZipEntries + ' ZIP entries; each decoded report up to ' + DMARC_LIMITS.maxReportBytes + ' bytes and ' + DMARC_LIMITS.maxTotalDecodedBytes + ' bytes per call; at most ' + DMARC_TOOL_LIMITS.maxRecordsReturned + ' records returned (`recordsTruncated` says when more were cut).',
    inputSchema: {
      ...accountSelector,
      folder: z.string().default('INBOX').describe('Folder holding the report emails'),
      uid: uidList(`Single email UID or array of up to ${DMARC_TOOL_LIMITS.maxUidsPerCall} UIDs of DMARC report emails (all in \`folder\`).`).nonoptional(),
      detail: z.enum(['issues', 'full']).default('issues').describe('"issues" (default): per report, return totals plus only records with a DKIM, SPF or DMARC failure. "full": return every record.'),
    }
  }, async ({ accountId: rawAccountId, accountName, folder, uid, detail }) => {
    const accountId = accountManager.resolveAccountId(rawAccountId, accountName);
    const uids: number[] = Array.isArray(uid) ? (uid as number[]) : [uid as number];
    if (uids.length > DMARC_TOOL_LIMITS.maxUidsPerCall) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: `Too many UIDs (${uids.length}); pass at most ${DMARC_TOOL_LIMITS.maxUidsPerCall} per call.`,
          }, null, 2)
        }]
      };
    }
    const budget = new DecodeBudget();
    let downloadRemaining: number = DMARC_LIMITS.maxTotalMessageBytes;

    const reports: Array<{ uid: number; attachment: string; report: Omit<DmarcReport, 'records'> & { records: DmarcRecord[] } }> = [];
    const errors: Array<{ uid: number; attachment?: string; error: string }> = [];

    for (const u of uids) {
      let attachments: Array<{ content: Buffer; contentType: string; filename: string }>;
      if (downloadRemaining <= 0) {
        errors.push({ uid: u, error: `Skipped: this call already downloaded ${DMARC_LIMITS.maxTotalMessageBytes} bytes of mail, the per-call limit` });
        continue;
      }
      try {
        const fetched = await imapService.getAllAttachments(accountId, folder, u, {
          maxMessageBytes: Math.min(DMARC_LIMITS.maxMessageBytes, downloadRemaining),
          maxAttachments: DMARC_LIMITS.maxAttachmentsPerMessage,
        });
        downloadRemaining -= fetched.messageBytes;
        attachments = fetched.attachments;
      } catch (err) {
        errors.push({ uid: u, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      let found = 0;
      for (const att of attachments) {
        let docs: Array<{ name: string; xml: string }>;
        try {
          docs = extractDmarcXml(att.content, att.filename, budget);
        } catch (err) {
          errors.push({ uid: u, attachment: att.filename, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        for (const doc of docs) {
          try {
            const report = parseDmarcXml(doc.xml);
            reports.push({ uid: u, attachment: att.filename, report });
            found++;
          } catch (err) {
            errors.push({ uid: u, attachment: att.filename, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      if (found === 0 && !errors.some(e => e.uid === u)) {
        errors.push({ uid: u, error: 'No DMARC report attachment (.zip, .gz or .xml) found in this email' });
      }
    }

    // Pick the records to return.
    let recordBudget: number = DMARC_TOOL_LIMITS.maxRecordsReturned;
    let recordsTruncated = false;
    const shown = reports.map(r => {
      const wanted = detail === 'full' ? r.report.records : r.report.records.filter(isIssue);
      const kept = wanted.slice(0, recordBudget);
      if (kept.length < wanted.length) recordsTruncated = true;
      recordBudget -= kept.length;
      return { ...r, report: { ...r.report, records: kept } };
    });

    // Cross-report aggregation. Every sum is checked, so totals across reports
    // can't overflow into Infinity or lose precision either.
    let aggregate;
    try {
      aggregate = aggregateReports();
    } catch (err) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: err instanceof Error ? err.message : String(err),
            ...(errors.length > 0 ? { errors } : {}),
          }, null, 2)
        }]
      };
    }
    const { allIssues, issues, issuesTruncated, totals } = aggregate;

    function aggregateReports() {
      // Cross-report view of failing sources, so one glance answers "anything wrong?".
      const issueMap = new Map<string, { sourceIp: string; headerFrom?: string; messages: number; dkimFail: number; spfFail: number; dmarcFail: number; reporters: Set<string> }>();
      for (const r of reports) {
        for (const rec of r.report.records.filter(isIssue)) {
          const key = `${rec.sourceIp}|${rec.headerFrom ?? ''}`;
          const entry = issueMap.get(key) ?? { sourceIp: rec.sourceIp, headerFrom: rec.headerFrom, messages: 0, dkimFail: 0, spfFail: 0, dmarcFail: 0, reporters: new Set<string>() };
          entry.messages = checkedAdd(entry.messages, rec.count);
          if (rec.dkim !== 'pass') entry.dkimFail = checkedAdd(entry.dkimFail, rec.count);
          if (rec.spf !== 'pass') entry.spfFail = checkedAdd(entry.spfFail, rec.count);
          if (rec.dmarc === 'fail') entry.dmarcFail = checkedAdd(entry.dmarcFail, rec.count);
          if (r.report.orgName) entry.reporters.add(r.report.orgName);
          issueMap.set(key, entry);
        }
      }
      const allIssues = [...issueMap.values()].sort((a, b) => b.messages - a.messages);
      const issuesTruncated = allIssues.length > DMARC_TOOL_LIMITS.maxRecordsReturned;
      const issues = allIssues.slice(0, DMARC_TOOL_LIMITS.maxRecordsReturned).map(e => ({
        sourceIp: e.sourceIp,
        headerFrom: e.headerFrom,
        messages: e.messages,
        dmarcFail: e.dmarcFail,
        dkimFail: e.dkimFail,
        spfFail: e.spfFail,
        reporters: [...e.reporters],
      }));

      const totals = reports.reduce(
        (t, r) => ({
          messages: checkedAdd(t.messages, r.report.totals.messages),
          dmarcPass: checkedAdd(t.dmarcPass, r.report.totals.dmarcPass),
          dmarcFail: checkedAdd(t.dmarcFail, r.report.totals.dmarcFail),
          dkimFail: checkedAdd(t.dkimFail, r.report.totals.dkimFail),
          spfFail: checkedAdd(t.spfFail, r.report.totals.spfFail),
        }),
        { messages: 0, dmarcPass: 0, dmarcFail: 0, dkimFail: 0, spfFail: 0 }
      );
      return { allIssues, issues, issuesTruncated, totals };
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: errors.length === 0,
          reportCount: reports.length,
          allPass: reports.length > 0 && allIssues.length === 0 && errors.length === 0,
          totals,
          issues,
          reports: shown.map(r => ({ uid: r.uid, attachment: r.attachment, ...r.report })),
          ...(recordsTruncated ? { recordsTruncated: true } : {}),
          ...(issuesTruncated ? { issuesTruncated: true, issueCount: allIssues.length } : {}),
          ...(errors.length > 0 ? { errors } : {}),
        }, null, 2)
      }]
    };
  });
}
