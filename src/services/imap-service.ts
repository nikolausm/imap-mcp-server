import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { ImapAccount, EmailMessage, EmailContent, EmailBodyFormat, EmailLocation, Folder, SearchCriteria, SearchOptions, SentSaveResult, DEFAULT_BODY_MAX_LENGTH, DEFAULT_BODY_FORMAT, isSystemFlag } from '../types/index.js';
import type { AccountManager } from './account-manager.js';
import { htmlToMarkdown, normalizeWhitespace } from './html-to-markdown.js';
import { assertCredentialsResolved } from '../utils/env-credentials.js';
import { classifyCopyDestination, isTrashOrJunk } from '../utils/copy-policy.js';
import { isNonSelectable } from '../utils/search-folders.js';
import { resolveAccountProvider } from '../providers/email-providers.js';
import { matchesSearchCriteria, extractMessageIds } from '../utils/client-side-search.js';
import { ImapOperationError } from '../utils/operation-error.js';

/**
 * Upper bound on messages whose source is downloaded and parsed for a
 * client-side body search (#138). Cheaper criteria are applied first, so this
 * only bites when the remaining candidate set is still large.
 */
export const CLIENT_SIDE_BODY_SEARCH_MAX = 2000;

export const SEARCH_UNAVAILABLE_MESSAGE =
  'The IMAP server returned no SEARCH results although the folder is not empty — its SEARCH ' +
  'command appears to be broken (seen with Strato, #138). Refusing to delete based on a ' +
  'client-side match. Use imap_search_emails to find the messages, then imap_bulk_delete ' +
  'with their UIDs.';

/**
 * Providers that require IMAP access to be manually enabled in account settings.
 * Each entry maps a host pattern to a human-readable hint.
 */
const PROVIDERS_REQUIRING_IMAP_ENABLE: Array<{ pattern: RegExp; name: string; settingsPath: string }> = [
  {
    pattern: /gmx\.(net|de|at|ch|com)/i,
    name: 'GMX',
    settingsPath: 'Settings → Email → POP3 & IMAP → Enable IMAP access',
  },
  {
    pattern: /web\.de/i,
    name: 'WEB.DE',
    settingsPath: 'Settings → Email → POP3 & IMAP → Enable IMAP access',
  },
  {
    pattern: /zoho\.(com|eu)/i,
    name: 'Zoho Mail',
    settingsPath: 'Settings → Mail Accounts → IMAP Access → Enable',
  },
  {
    pattern: /yahoo\.(com|de|co\.uk|fr|es|it)/i,
    name: 'Yahoo Mail',
    settingsPath: 'Account Security settings → Generate app password',
  },
  {
    pattern: /gmail\.com|googlemail\.com/i,
    name: 'Gmail',
    settingsPath: 'Settings → See all settings → Forwarding and POP/IMAP → Enable IMAP',
  },
];

/**
 * Error message patterns that indicate IMAP access is disabled at the provider.
 */
const IMAP_DISABLED_PATTERNS = [
  /imap.*disabled/i,
  /imap.*not.*enabled/i,
  /imap.*access.*denied/i,
  /\[UNAVAILABLE\]/i,
  /\[ALERT\].*imap/i,
  /imap.*not.*activated/i,
  /please.*enable.*imap/i,
  /enable.*imap.*access/i,
  /pop3.*imap.*disabled/i,
];

/**
 * Enriches a connection error with a provider-specific hint when IMAP access
 * may need to be manually enabled in the account settings.
 */
function enrichConnectionError(error: unknown, host: string): string {
  const originalMessage = error instanceof Error ? error.message : 'Connection failed';

  // Check if the error message already indicates IMAP is disabled
  const looksLikeImapDisabled = IMAP_DISABLED_PATTERNS.some(pattern => pattern.test(originalMessage));

  if (!looksLikeImapDisabled) {
    return originalMessage;
  }

  const matchedProvider = PROVIDERS_REQUIRING_IMAP_ENABLE.find(p => p.pattern.test(host));

  if (matchedProvider) {
    return (
      `${originalMessage}\n\n` +
      `Hint: ${matchedProvider.name} requires IMAP access to be manually enabled. ` +
      `Go to: ${matchedProvider.settingsPath}`
    );
  }

  // Generic hint when error looks IMAP-related but provider is unknown
  return (
    `${originalMessage}\n\n` +
    `Hint: Some providers (e.g. GMX, WEB.DE, Zoho) require IMAP access to be manually enabled ` +
    `in the account settings (usually under Settings → Email → POP3 & IMAP).`
  );
}

interface ConnectionState {
  client: ImapFlow;
  account: ImapAccount;
  isConnected: boolean;
}

interface EmailContentOptions {
  includeAttachmentText?: boolean;
  maxAttachmentTextBytes?: number;
  maxAttachmentTextChars?: number;
  // Controls how the body is returned. 'markdown' (default) returns markdownContent and omits
  // raw htmlContent so HTML never crosses the MCP boundary; 'html' keeps the legacy raw HTML;
  // 'text' returns plain text only; 'auto' prefers a substantive text/plain part, else markdown.
  bodyFormat?: EmailBodyFormat;
  // Minimum length of a text/plain part to treat it as the substantive body (markdown/auto).
  markdownThreshold?: number;
}

/**
 * Per-uid result returned by `moveEmail` when an array of UIDs is supplied.
 * `uidMap` is the server's mapping (source uid → destination uid); populated
 * when the server reports it, omitted otherwise.
 */
export interface MoveEmailBatchResultItem {
  uid: number;
  destination: string;
  uidMap?: Record<number, number>;
}

/**
 * Outcome of copying one UID with `copyEmail`.
 *
 * - `copied`: the server confirmed the copy.
 * - `failed`: definitely not copied (UID not in the source folder, or the
 *   server refused the command while the connection stayed up).
 * - `uncertain`: the connection dropped while the command was in flight, so a
 *   copy may or may not exist in the destination. Never retried automatically.
 * - `not_attempted`: skipped because an earlier UID ended `uncertain`.
 */
export type CopyEmailStatus = 'copied' | 'failed' | 'uncertain' | 'not_attempted';

export interface CopyEmailResultItem {
  uid: number;
  status: CopyEmailStatus;
  /** Source uid → destination uid, only when the server reported it (UIDPLUS COPYUID). */
  uidMap?: Record<number, number>;
  error?: string;
}

/**
 * Which rule let the copy through: `label_destination` when the provider's
 * registry rule treats the destination as a label folder (a rule about the
 * provider, not a guarantee about this server), `acknowledged` when no rule
 * applies and the caller accepted with acknowledgeSourceMayChange that the
 * original might leave its folder.
 */
export type CopyRule = 'label_destination' | 'acknowledged';

/** Most UIDs one imap_copy_email call takes (one COPY is sent per UID). */
export const MAX_COPY_UIDS = 1000;

export interface CopyEmailResult {
  source: string;
  destination: string;
  /** Registry id of the account's provider, or null when none was identified. */
  provider: string | null;
  copyRule: CopyRule;
  results: CopyEmailResultItem[];
}

function uncertainCopyError(err?: unknown): string {
  const detail = err instanceof Error ? ` (${err.message})` : '';
  return `The connection dropped during the copy${detail}; the message may or may not have been copied. ` +
    'Check the destination folder before trying again.';
}

export interface MoveEmailBatchResult {
  path: string;
  destination: string;
  destinationCreated?: boolean;
  results: MoveEmailBatchResultItem[];
}

/**
 * Parse a raw RFC 822 header block into a map of lowercased header name → value.
 * Handles header folding (continuation lines starting with whitespace) and
 * joins repeated headers (e.g. multiple `Received`/`Authentication-Results`)
 * with newlines. Intentionally lightweight — no MIME word decoding — because
 * callers use it for plain string/regex matching (spam header analysis).
 */
export function parseRawHeaders(raw: Buffer | string): Record<string, string> {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  const headers: Record<string, string> = {};
  let current: { key: string; value: string } | null = null;

  const commit = () => {
    if (!current) return;
    const key = current.key.toLowerCase().trim();
    const val = current.value.trim();
    if (key) {
      headers[key] = headers[key] !== undefined ? `${headers[key]}\n${val}` : val;
    }
    current = null;
  };

  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue;
    if (/^[ \t]/.test(line)) {
      // Folded continuation of the previous header.
      if (current) current.value += ` ${line.trim()}`;
      continue;
    }
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    commit();
    current = { key: line.slice(0, idx), value: line.slice(idx + 1) };
  }
  commit();

  return headers;
}

/** RFC 3501 §5.1: the name INBOX is case-insensitive. */
function isInbox(path: string): boolean {
  return path.trim().toUpperCase() === 'INBOX';
}

export class ImapService {
  private connections: Map<string, ConnectionState> = new Map();
  private reconnectAttempts: Map<string, number> = new Map();
  private maxReconnectAttempts = 3;
  private accountManager?: AccountManager;

  setAccountManager(accountManager: AccountManager): void {
    this.accountManager = accountManager;
  }

  async connect(account: ImapAccount): Promise<void> {
    const existing = this.connections.get(account.id);
    if (existing?.isConnected) {
      return;
    }

    // Fail with the missing variable name rather than dialing out with a blank
    // credential and getting back an indistinguishable "AUTHENTICATE failed".
    assertCredentialsResolved(account, 'imap');

    const client = new ImapFlow({
      host: account.host,
      port: account.port,
      secure: account.tls,
      // Validate the certificate against the host we actually dial. On a
      // STARTTLS upgrade imapflow passes no host to Node's TLS layer, and for
      // an IP host it also omits the SNI servername, so Node would otherwise
      // check the cert against a default of "localhost" and reject a cert
      // bound to e.g. 127.0.0.1 (local bridges like ProtonMail Bridge).
      tls: { host: account.host },
      // imapflow opportunistically upgrades a non-`secure` connection via
      // STARTTLS whenever the server advertises it, independent of `secure`.
      // That's the desired behavior for the common STARTTLS-on-submission-port
      // case, but some providers advertise STARTTLS on a hostname covered only
      // by a shared/wildcard cert that doesn't match — allowStartTLS: false
      // lets an account opt out and stay on the plain connection.
      ...(account.allowStartTLS === false ? { doSTARTTLS: false } : {}),
      auth: {
        user: account.user,
        pass: account.password,
        loginMethod: account.loginMethod,
      },
      logger: false,
    });

    // Set up event handlers for connection management
    client.on('error', (err) => {
      console.error(`IMAP error for account ${account.id}:`, err.message);
      const state = this.connections.get(account.id);
      if (state) {
        state.isConnected = false;
      }
    });

    client.on('close', () => {
      const state = this.connections.get(account.id);
      if (state) {
        state.isConnected = false;
      }
    });

    try {
      await client.connect();
    } catch (err) {
      throw new Error(enrichConnectionError(err, account.host));
    }

    this.connections.set(account.id, {
      client,
      account,
      isConnected: true,
    });
    this.reconnectAttempts.set(account.id, 0);
  }

  async disconnect(accountId: string): Promise<void> {
    const state = this.connections.get(accountId);
    if (state) {
      try {
        await state.client.logout();
      } catch {
        // Ignore logout errors
      }
      this.connections.delete(accountId);
      this.reconnectAttempts.delete(accountId);
    }
  }

  private async ensureConnected(accountId: string): Promise<ImapFlow> {
    let state = this.connections.get(accountId);
    if (!state) {
      // Auto-connect using stored account credentials
      if (this.accountManager) {
        const account = this.accountManager.getAccount(accountId);
        if (account) {
          await this.connect(account);
          state = this.connections.get(accountId);
        }
      }
      if (!state) {
        throw new Error(`No connection configured for account ${accountId}`);
      }
    }

    if (!state.isConnected || !state.client.usable) {
      // Try to reconnect. ImapFlow instances are single-use: once a client has
      // connected and then closed (e.g. an idle-timeout between two tool calls),
      // calling .connect() on the SAME object throws "Can not re-use ImapFlow
      // instance". So tear the dead client down and build a fresh one via
      // connect(), instead of reusing state.client.
      const attempts = this.reconnectAttempts.get(accountId) || 0;
      if (attempts >= this.maxReconnectAttempts) {
        throw new Error(`Failed to reconnect to account ${accountId} after ${this.maxReconnectAttempts} attempts`);
      }

      this.reconnectAttempts.set(accountId, attempts + 1);
      console.log(`Reconnecting to account ${accountId} (attempt ${attempts + 1})`);

      const account = state.account;
      try {
        // Dispose the unusable instance; the connection is already gone, so
        // ignore any teardown error.
        try {
          await state.client.logout();
        } catch {
          // ignore
        }
        this.connections.delete(accountId);

        // Build a brand-new ImapFlow client + connection state. connect() resets
        // the reconnect-attempt counter to 0 on success.
        await this.connect(account);
        state = this.connections.get(accountId);
        if (!state) {
          throw new Error('connection state missing after reconnect');
        }
      } catch (err) {
        throw new Error(`Failed to reconnect: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return state.client;
  }

  async listFolders(accountId: string): Promise<Folder[]> {
    const client = await this.ensureConnected(accountId);
    const folders: Folder[] = [];

    const list = await client.list();
    for (const folder of list) {
      folders.push({
        name: folder.path,
        delimiter: folder.delimiter,
        attributes: Array.from(folder.flags || []),
        specialUse: folder.specialUse,
        children: (folder as any).folders ? this.convertFolderList((folder as any).folders) : undefined,
      });
    }

    return folders;
  }

  private convertFolderList(folders: any[]): Folder[] {
    return folders.map(f => ({
      name: f.path,
      delimiter: f.delimiter,
      attributes: Array.from(f.flags || []),
      specialUse: f.specialUse,
      children: f.folders ? this.convertFolderList(f.folders) : undefined,
    }));
  }

  async selectFolder(accountId: string, folderName: string): Promise<any> {
    const client = await this.ensureConnected(accountId);
    return await client.mailboxOpen(folderName);
  }

  async getFolderStatus(accountId: string, folderName: string): Promise<{
    messages: number;
    recent: number;
    unseen: number;
    uidValidity: number;
    uidNext: number;
  }> {
    const client = await this.ensureConnected(accountId);
    const status = await client.status(folderName, {
      messages: true,
      recent: true,
      unseen: true,
      uidNext: true,
      uidValidity: true,
    });
    // imapflow >= 2.2 returns false when STATUS fails for a reason other than a missing mailbox
    if (!status) {
      throw new Error(`STATUS failed for folder "${folderName}"`);
    }
    return {
      messages: Number(status.messages ?? 0),
      recent: Number(status.recent ?? 0),
      unseen: Number(status.unseen ?? 0),
      uidValidity: Number(status.uidValidity ?? 0),
      uidNext: Number(status.uidNext ?? 0),
    };
  }

  /**
   * Search a folder by criteria. By default returns lightweight headers only;
   * set `options.includeBody = true` to fetch the RFC822 source in the same
   * round-trip and parse the body with mailparser (markdown by default,
   * matching `imap_get_email`).
   *
   * Backwards-compatible: when `options` is omitted or `includeBody` is
   * false, the returned shape is identical to the previous version — no
   * body fields attached.
   */
  async searchEmails(
    accountId: string,
    folderName: string,
    criteria: SearchCriteria,
    options?: SearchOptions,
  ): Promise<EmailMessage[]> {
    const client = await this.ensureConnected(accountId);
    const includeBody = options?.includeBody === true;
    const bodyMaxLength = options?.bodyMaxLength ?? DEFAULT_BODY_MAX_LENGTH;

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);

      const uids = await this.searchUids(client, criteria, options?.clientSideFallback !== false);

      if (!uids || uids.length === 0) {
        return [];
      }

      // Fetch envelopes + flags + internalDate, and — when includeBody — the
      // RFC822 source in the same round-trip (one `client.fetch` call).
      // Including `source: true` lets us parse the body with mailparser
      // without an extra fetch per message.
      const fetchQuery: any = {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        ...(includeBody ? { source: true } : {}),
      };

      const messages: EmailMessage[] = [];

      for await (const msg of client.fetch(uids, fetchQuery, { uid: true })) {
        const flags = Array.from(msg.flags || []) as string[];
        const base: EmailMessage = {
          uid: msg.uid,
          date: new Date(msg.internalDate || msg.envelope?.date || Date.now()),
          from: msg.envelope?.from?.[0] ? this.formatAddress(msg.envelope.from[0]) : '',
          to: msg.envelope?.to?.map((addr: any) => this.formatAddress(addr)) || [],
          subject: msg.envelope?.subject || '',
          messageId: msg.envelope?.messageId || '',
          inReplyTo: msg.envelope?.inReplyTo,
          flags,
          customKeywords: flags.filter(f => !isSystemFlag(f)),
        };

        if (!includeBody || !msg.source) {
          messages.push(base);
          continue;
        }

        try {
          const rendered = await this.buildEmailContentFromSource(msg.uid, msg.source, msg.flags, {
            bodyFormat: options?.bodyFormat ?? DEFAULT_BODY_FORMAT,
            bodyMaxLength,
            includeAttachmentText: false,
          });
          messages.push(this.mergeBodyIntoMessage(base, rendered, options?.bodyFormat ?? DEFAULT_BODY_FORMAT));
        } catch {
          // Parsing one source failed — keep the headers, omit body fields.
          messages.push(base);
        }
      }

      return messages;
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * SEARCH the currently open mailbox for `criteria` and return matching UIDs.
   *
   * Some servers answer every SEARCH with an empty set even though the mailbox
   * holds messages (Strato since mid-2026, #138) — FETCH keeps working there.
   * An empty answer for a non-empty mailbox is therefore double-checked: if
   * `SEARCH ALL` comes back empty as well, SEARCH is broken and the criteria
   * are evaluated client-side over FETCHed envelopes instead. With
   * `allowFallback` false (destructive callers) that case throws instead.
   */
  private async searchUids(client: any, criteria: SearchCriteria, allowFallback: boolean): Promise<number[]> {
    const query = this.buildSearchQuery(criteria);
    const uids = await client.search(query, { uid: true });
    if (uids && uids.length > 0) {
      return uids;
    }

    const isAllQuery = query.all === true && Object.keys(query).length === 1;
    const broken = isAllQuery ? this.mailboxHasMessages(client) : await this.searchIsBroken(client);
    if (!broken) {
      return [];
    }
    if (!allowFallback) {
      throw new Error(SEARCH_UNAVAILABLE_MESSAGE);
    }
    return this.clientSideSearch(client, criteria);
  }

  private mailboxHasMessages(client: any): boolean {
    const exists = Number(client.mailbox?.exists);
    return Number.isFinite(exists) && exists > 0;
  }

  /** True when the open mailbox has messages but `SEARCH ALL` finds none (#138). */
  private async searchIsBroken(client: any): Promise<boolean> {
    if (!this.mailboxHasMessages(client)) {
      return false;
    }
    const all = await client.search({ all: true }, { uid: true });
    return !all || all.length === 0;
  }

  /**
   * Evaluate `criteria` without SEARCH: FETCH every envelope in the open
   * mailbox and filter locally. A `body` criterion is applied last, and only
   * to the candidates left after the cheaper criteria, by parsing their source.
   */
  private async clientSideSearch(client: any, criteria: SearchCriteria): Promise<number[]> {
    const candidates: number[] = [];
    for await (const msg of client.fetch('1:*', { uid: true, envelope: true, flags: true, internalDate: true })) {
      if (matchesSearchCriteria(msg, criteria)) {
        candidates.push(msg.uid);
      }
    }

    if (!criteria.body || candidates.length === 0) {
      return candidates;
    }
    if (candidates.length > CLIENT_SIDE_BODY_SEARCH_MAX) {
      throw new Error(
        `This server's SEARCH is unavailable (#138), so a body search has to download each message. ` +
        `${candidates.length} messages are candidates (limit ${CLIENT_SIDE_BODY_SEARCH_MAX}) — ` +
        `narrow the search with since/before/from/to/subject.`
      );
    }

    const needle = criteria.body.toLowerCase();
    const matches: number[] = [];
    for await (const msg of client.fetch(candidates, { uid: true, source: true }, { uid: true })) {
      if (!msg.source) continue;
      try {
        const parsed = await simpleParser(msg.source);
        // Plain text only, like IMAP BODY: searching the HTML would match tag
        // and CSS names. mailparser derives `text` from HTML-only messages.
        if ((parsed.text || '').toLowerCase().includes(needle)) {
          matches.push(msg.uid);
        }
      } catch {
        // Unparseable source — treat as non-matching rather than failing the search.
      }
    }
    return matches;
  }

  /**
   * Fetch the raw headers for a set of UIDs in a single round-trip and return a
   * map of uid → parsed header record (lowercased header names). Does **not**
   * fetch or parse message bodies — used for lightweight header analysis such
   * as spam indicator checks. UIDs with no headers returned are omitted.
   */
  async fetchHeadersForUids(
    accountId: string,
    folderName: string,
    uids: number[],
  ): Promise<Map<number, Record<string, string>>> {
    const result = new Map<number, Record<string, string>>();
    if (!uids || uids.length === 0) {
      return result;
    }

    const client = await this.ensureConnected(accountId);
    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      for await (const msg of client.fetch(uids, { uid: true, headers: true }, { uid: true })) {
        if (!msg.headers) continue;
        result.set(msg.uid, parseRawHeaders(msg.headers));
      }
      return result;
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Decoded envelope fields (sender, subject, date, Message-ID) for specific
   * UIDs. Unlike {@link fetchHeadersForUids}, RFC 2047 encoded-words are
   * already decoded by imapflow, so values are human-readable. UIDs that no
   * longer exist are simply absent from the map.
   */
  async fetchEnvelopesForUids(
    accountId: string,
    folderName: string,
    uids: number[],
  ): Promise<Map<number, { from: string; subject: string; date: string; messageId: string }>> {
    const result = new Map<number, { from: string; subject: string; date: string; messageId: string }>();
    if (!uids || uids.length === 0) {
      return result;
    }

    const client = await this.ensureConnected(accountId);
    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      for await (const msg of client.fetch(uids, { uid: true, envelope: true }, { uid: true })) {
        const env: any = msg.envelope ?? {};
        result.set(msg.uid, {
          from: env.from?.[0] ? this.formatAddress(env.from[0]) : '',
          subject: env.subject || '',
          date: env.date ? new Date(env.date).toISOString() : '',
          messageId: env.messageId || '',
        });
      }
      return result;
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Get the newest `count` messages in `folderName`. By default returns
   * lightweight headers only; set `options.includeBody = true` to also fetch
   * and parse the body of each message.
   *
   * Backwards-compatible: when `options` is omitted, the returned shape is
   * identical to the previous version.
   */
  /**
   * Address the newest `count` messages of the currently open mailbox.
   *
   * Preferred form is a sequence-number range derived from EXISTS, which the
   * server already reported when the mailbox was selected. Some servers answer
   * SEARCH with an empty set even though EXISTS is non-zero (#138), which used
   * to make every read path here come back empty.
   *
   * Returns `null` when the mailbox is genuinely empty, or the SEARCH-derived
   * UID list when the mailbox metadata is unavailable for some reason.
   */
  private async latestMessageRange(
    client: any,
    count: number,
  ): Promise<{ value: any; options: any } | null> {
    const exists = Number(client.mailbox?.exists);

    if (Number.isFinite(exists)) {
      if (exists <= 0) {
        return null;
      }
      const first = Math.max(1, exists - count + 1);
      // No `uid: true` here — this is a sequence-number range.
      return { value: `${first}:${exists}`, options: {} };
    }

    const uids = await client.search({ all: true }, { uid: true });
    if (!uids || uids.length === 0) {
      return null;
    }
    return { value: [...uids].sort((a: number, b: number) => a - b).slice(-count), options: { uid: true } };
  }

  async getLatestEmails(
    accountId: string,
    folderName: string,
    count: number,
    options?: SearchOptions,
  ): Promise<EmailMessage[]> {
    const client = await this.ensureConnected(accountId);
    const includeBody = options?.includeBody === true;
    const bodyMaxLength = options?.bodyMaxLength ?? DEFAULT_BODY_MAX_LENGTH;

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);

      const fetchQuery: any = {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        ...(includeBody ? { source: true } : {}),
      };

      // Opening the mailbox already told us how many messages it holds, and
      // IMAP orders sequence numbers by arrival — so the newest `count`
      // messages are simply the tail of that range. Fetching them by sequence
      // number needs no SEARCH at all: one round-trip fewer, and immune to
      // servers that answer SEARCH with nothing despite a non-zero EXISTS
      // (#138). Falls back to SEARCH only if the mailbox metadata is missing.
      const range = await this.latestMessageRange(client, count);
      if (range === null) {
        return [];
      }

      const messages: EmailMessage[] = [];

      for await (const msg of client.fetch(range.value, fetchQuery, range.options)) {
        const flags = Array.from(msg.flags || []) as string[];
        const base: EmailMessage = {
          uid: msg.uid,
          date: new Date(msg.internalDate || msg.envelope?.date || Date.now()),
          from: msg.envelope?.from?.[0] ? this.formatAddress(msg.envelope.from[0]) : '',
          to: msg.envelope?.to?.map((addr: any) => this.formatAddress(addr)) || [],
          subject: msg.envelope?.subject || '',
          messageId: msg.envelope?.messageId || '',
          inReplyTo: msg.envelope?.inReplyTo,
          flags,
          customKeywords: flags.filter(f => !isSystemFlag(f)),
        };

        if (!includeBody || !msg.source) {
          messages.push(base);
          continue;
        }

        try {
          const rendered = await this.buildEmailContentFromSource(msg.uid, msg.source, msg.flags, {
            bodyFormat: options?.bodyFormat ?? DEFAULT_BODY_FORMAT,
            bodyMaxLength,
            includeAttachmentText: false,
          });
          messages.push(this.mergeBodyIntoMessage(base, rendered, options?.bodyFormat ?? DEFAULT_BODY_FORMAT));
        } catch {
          // One source failed to parse — keep the headers, drop the body.
          messages.push(base);
        }
      }

      return messages.sort((a, b) => b.date.getTime() - a.date.getTime());
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Flatten a mailparser AddressObject (or array of them) into one string per
   * address. `AddressObject.text` joins every address of the header into a
   * single "A <a>, B <b>" string, which breaks per-address handling such as
   * the reply-all self/duplicate filter. Group members are flattened in.
   */
  private addressList(value: any): string[] {
    const objects = Array.isArray(value) ? value : value ? [value] : [];
    const out: string[] = [];
    const walk = (entries: any[]) => {
      for (const entry of entries || []) {
        if (entry?.group) {
          walk(entry.group);
        } else if (entry?.address) {
          out.push(this.formatAddress(entry));
        }
      }
    };
    for (const obj of objects) {
      if (Array.isArray(obj?.value)) {
        walk(obj.value);
      } else if (obj?.text) {
        out.push(obj.text);
      }
    }
    return out;
  }

  private formatAddress(addr: any): string {
    if (!addr) return '';
    if (addr.name) {
      return `${addr.name} <${addr.address}>`;
    }
    return addr.address || '';
  }

  async getEmailContent(
    accountId: string,
    folderName: string,
    uid: number,
    options: EmailContentOptions = {}
  ): Promise<EmailContent> {
    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);

      const source = await client.fetchOne(uid, { source: true, flags: true }, { uid: true });

      if (!source || !source.source) {
        throw new Error(`Email with UID ${uid} not found`);
      }

      return await this.buildEmailContentFromSource(uid, source.source, source.flags, options);
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Parse a raw RFC822 source Buffer with mailparser and render body/header
   * fields according to `options`. Used by both `getEmailContent` (single
   * message) and the includeBody paths in `searchEmails`/`getLatestEmails`/
   * `findThreadMessages` so body rendering stays in one place.
   *
   * `bodyMaxLength` caps each populated body field independently. Search /
   * latest / thread callers pass a small cap (default 10000) to protect the
   * context window when returning many messages at once; `getEmailContent`
   * leaves it undefined so the caller-controlled `maxContentLength` (in
   * `email-tools.ts`) applies unchanged.
   */
  private async buildEmailContentFromSource(
    uid: number,
    source: Buffer,
    flags: any,
    options: EmailContentOptions & { bodyMaxLength?: number } = {}
  ): Promise<EmailContent> {
    const {
      includeAttachmentText = false,
      maxAttachmentTextBytes = 256 * 1024,
      maxAttachmentTextChars = 100000,
      bodyFormat = 'markdown',
      markdownThreshold = 200,
      bodyMaxLength,
    } = options;

    const parsed = await simpleParser(source);
    const flagArray = Array.from(flags || []) as string[];

    const cap = (s: string | undefined): string | undefined => {
      if (s === undefined) return undefined;
      if (bodyMaxLength === undefined || bodyMaxLength <= 0) return s;
      return s.length > bodyMaxLength ? s.substring(0, bodyMaxLength) : s;
    };

    // Body assembly per bodyFormat. The point is that raw HTML never crosses the boundary
    // unless explicitly requested via bodyFormat: 'html'.
    const rawText = parsed.text || undefined;
    const rawHtml = parsed.html || undefined;
    let textContent: string | undefined;
    let htmlContent: string | undefined;
    let markdownContent: string | undefined;

    if (bodyFormat === 'html') {
      textContent = cap(rawText);
      htmlContent = cap(rawHtml);
    } else if (bodyFormat === 'text') {
      // Plain text if present, else a tag-stripped/normalized rendering of the HTML.
      const baseText = rawText ? normalizeWhitespace(rawText) : (rawHtml ? htmlToMarkdown(rawHtml) : undefined);
      textContent = cap(baseText);
    } else {
      // 'markdown' (default) and 'auto': prefer a substantive text/plain part, else convert HTML.
      const cleanText = rawText ? normalizeWhitespace(rawText) : '';
      if (cleanText.length >= markdownThreshold) {
        markdownContent = cleanText;
      } else if (rawHtml) {
        markdownContent = htmlToMarkdown(rawHtml);
      } else {
        markdownContent = cleanText || undefined;
      }
      // Keep textContent for backward compatibility with consumers that still read it.
      textContent = rawText;
      markdownContent = cap(markdownContent);
    }

    const textAttachmentExtensions = ['.txt', '.md', '.markdown', '.csv', '.log', '.json', '.xml', '.yml', '.yaml'];
    const pdfExtensions = ['.pdf'];

    // Extract all raw headers as key-value pairs
    const headers: Record<string, string | string[]> = {};
    if (parsed.headers) {
      const headerToString = (v: unknown): string => {
        if (typeof v === 'string') return v;
        if (v instanceof Date) return v.toISOString();
        if (v && typeof v === 'object' && 'text' in v) return String((v as { text: string }).text);
        if (v && typeof v === 'object' && 'value' in v) return String((v as { value: string }).value);
        if (v && typeof v === 'object') return JSON.stringify(v);
        return String(v);
      };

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

    return {
      uid,
      date: parsed.date || new Date(),
      from: parsed.from?.text || '',
      to: this.addressList(parsed.to),
      cc: this.addressList(parsed.cc),
      replyTo: this.addressList(parsed.replyTo),
      subject: parsed.subject || '',
      messageId: parsed.messageId || '',
      inReplyTo: parsed.inReplyTo as string | undefined,
      references: parsed.references
        ? (Array.isArray(parsed.references) ? parsed.references : parsed.references.split(/\s+/)).filter(Boolean)
        : [],
      flags: flagArray,
      customKeywords: flagArray.filter(f => !isSystemFlag(f)),
      headers,
      textContent,
      htmlContent,
      markdownContent,
      bodyFormat,
      attachments: await Promise.all((parsed.attachments || []).map(async (att: any) => {
        const filename = att.filename || 'unknown';
        const contentType = att.contentType || 'application/octet-stream';
        const size = att.size || 0;
        const attachment = {
          filename,
          contentType,
          size,
          contentId: att.contentId,
        };

        if (!includeAttachmentText || !att?.content) {
          return attachment;
        }

        const contentTypeLower = String(contentType).toLowerCase();
        const filenameLower = String(filename).toLowerCase();
        const isTextContentType =
          contentTypeLower.startsWith('text/') ||
          ['application/json', 'application/xml', 'application/xhtml+xml', 'application/yaml', 'application/x-yaml'].includes(contentTypeLower);
        const hasTextExtension = textAttachmentExtensions.some(ext => filenameLower.endsWith(ext));
        const isTextAttachment = isTextContentType || hasTextExtension;

        // Check if this is a PDF
        const isPdf = contentTypeLower === 'application/pdf' || pdfExtensions.some(ext => filenameLower.endsWith(ext));

        if (isPdf && att?.content) {
          try {
            const { PDFParse } = await import('pdf-parse');
            const contentBuffer = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content);
            const pdfParser = new PDFParse({ data: contentBuffer });
            let rawText: string;
            try {
              const pdfData = await pdfParser.getText({ pageJoiner: '' });
              rawText = pdfData.text;
            } finally {
              await pdfParser.destroy();
            }
            const textTruncated = rawText.length > maxAttachmentTextChars;
            const textContent = textTruncated ? rawText.slice(0, maxAttachmentTextChars) : rawText;

            return {
              ...attachment,
              textContent,
              textContentTruncated: textTruncated || undefined,
            };
          } catch {
            // PDF parsing failed, return without text
            return attachment;
          }
        }

        if (!isTextAttachment) {
          return attachment;
        }

        const contentBuffer = Buffer.isBuffer(att.content) ? att.content : undefined;
        const contentLength = contentBuffer?.length ?? (typeof att.content === 'string' ? att.content.length : 0);
        if (contentLength > maxAttachmentTextBytes) {
          return attachment;
        }

        const rawText = contentBuffer ? contentBuffer.toString('utf8') : String(att.content);
        const textTruncated = rawText.length > maxAttachmentTextChars;
        const textContent = textTruncated ? rawText.slice(0, maxAttachmentTextChars) : rawText;

        return {
          ...attachment,
          textContent,
          textContentTruncated: textTruncated || undefined,
        };
      })),
    };
  }

  /**
   * Merge body fields rendered by `buildEmailContentFromSource` into a
   * lightweight `EmailMessage` returned by the search / latest / thread paths.
   * Only the body fields relevant to the requested `bodyFormat` are attached
   * (raw HTML stays out unless `bodyFormat: 'html'` was requested).
   */
  private mergeBodyIntoMessage(
    base: EmailMessage,
    rendered: EmailContent,
    bodyFormat: EmailBodyFormat,
  ): EmailMessage & {
    textContent?: string;
    htmlContent?: string;
    markdownContent?: string;
    bodyFormat: EmailBodyFormat;
  } {
    return {
      ...base,
      // Always prefer the body field the caller asked for, fall back to any
      // populated body field so a single-mode consumer never gets an empty
      // result when the message happened to only carry text/plain (markdown
      // mode returns textContent populated as a side-effect — preserve it).
      markdownContent: rendered.markdownContent,
      textContent: rendered.textContent,
      ...(bodyFormat === 'html' ? { htmlContent: rendered.htmlContent } : {}),
      bodyFormat,
    };
  }

  async getAttachmentContent(
    accountId: string,
    folderName: string,
    uid: number,
    filename: string
  ): Promise<{ content: Buffer; contentType: string; filename: string }> {
    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);

      const source = await client.fetchOne(uid, { source: true }, { uid: true });

      if (!source || !source.source) {
        throw new Error(`Email with UID ${uid} not found`);
      }

      const parsed = await simpleParser(source.source);
      // Exact match first (preserves existing behaviour), then a normalized
      // match: macOS senders ship filenames in NFD (u + U+0308) while an LLM
      // that read the listing and calls back with the same name has usually
      // gone through NFC, so a byte-wise compare fails on identical-looking
      // strings (#168). contentId is reported with angle brackets by
      // mailparser; accept the bare form too.
      const normalizeName = (value: unknown): string =>
        typeof value === 'string'
          ? value.normalize('NFC').trim().replace(/^<|>$/g, '')
          : '';
      const wanted = normalizeName(filename);
      const attachment =
        parsed.attachments?.find(
          (att: any) => att.filename === filename || att.contentId === filename
        ) ??
        (wanted !== ''
          ? parsed.attachments?.find(
              (att: any) =>
                normalizeName(att.filename) === wanted ||
                normalizeName(att.contentId) === wanted
            )
          : undefined);

      if (!attachment) {
        throw new Error(`Attachment "${filename}" not found in email UID ${uid}`);
      }

      return {
        content: attachment.content,
        contentType: attachment.contentType || 'application/octet-stream',
        filename: attachment.filename || 'unknown',
      };
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Original message parts needed to quote it in a reply draft: the HTML with
   * cid: links kept (mailparser would otherwise inline images as data: URIs,
   * which Outlook blocks), the plain text, the date, and every attachment that
   * has a Content-ID (the caller keeps the ones the HTML references).
   */
  async getReplyQuoteSource(
    accountId: string,
    folderName: string,
    uid: number
  ): Promise<{
    html?: string;
    text?: string;
    date?: Date;
    inline: Array<{ cid: string; content: Buffer; contentType: string; filename: string }>;
  }> {
    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      const source = await client.fetchOne(uid, { source: true }, { uid: true });
      if (!source || !source.source) {
        throw new Error(`Email with UID ${uid} not found`);
      }
      const parsed: any = await simpleParser(source.source, { keepCidLinks: true } as any);
      const inline = (parsed.attachments || [])
        .filter((att: any) => typeof att.contentId === 'string' && att.contentId.trim() !== '')
        .map((att: any) => ({
          cid: String(att.contentId).trim().replace(/^<|>$/g, ''),
          content: att.content as Buffer,
          contentType: att.contentType || 'application/octet-stream',
          filename: att.filename || 'image',
        }));
      return {
        html: typeof parsed.html === 'string' ? parsed.html : undefined,
        text: typeof parsed.text === 'string' ? parsed.text : undefined,
        date: parsed.date instanceof Date ? parsed.date : undefined,
        inline,
      };
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Return every attachment of one message (filename, content type, bytes),
   * within size limits. Used by tools that need to read attachments without
   * knowing their names up front (e.g. DMARC report decoding).
   *
   * The message size the server reports (RFC822.SIZE) is checked before the
   * message is downloaded, so an oversized message is never fetched or
   * MIME-parsed; the downloaded length is checked again in case it differs.
   * Because MIME decoding (base64, quoted-printable) never expands its input,
   * this also bounds the parser's memory use. The attachment count is checked
   * after parsing.
   */
  async getAllAttachments(
    accountId: string,
    folderName: string,
    uid: number,
    limits: { maxMessageBytes: number; maxAttachments: number }
  ): Promise<{ messageBytes: number; attachments: Array<{ content: Buffer; contentType: string; filename: string }> }> {
    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      const meta = await client.fetchOne(uid, { size: true }, { uid: true });
      if (!meta) {
        throw new Error(`Email with UID ${uid} not found`);
      }
      const size = meta.size;
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
        throw new Error(`The server did not report a size for UID ${uid}; not downloaded`);
      }
      if (size > limits.maxMessageBytes) {
        throw new Error(`Email UID ${uid} is ${size} bytes, over the limit of ${limits.maxMessageBytes}; not downloaded`);
      }

      const source = await client.fetchOne(uid, { source: true }, { uid: true });
      if (!source || !source.source) {
        throw new Error(`Email with UID ${uid} not found`);
      }
      if (source.source.length > limits.maxMessageBytes) {
        throw new Error(`Email UID ${uid} downloaded as ${source.source.length} bytes, over the limit of ${limits.maxMessageBytes}`);
      }

      const parsed = await simpleParser(source.source, {
        skipHtmlToText: true,
        skipTextToHtml: true,
        skipImageLinks: true,
        skipTextLinks: true,
      });
      const attachments = parsed.attachments ?? [];
      if (attachments.length > limits.maxAttachments) {
        throw new Error(`Email UID ${uid} has ${attachments.length} attachments, over the limit of ${limits.maxAttachments}`);
      }
      return {
        messageBytes: source.source.length,
        attachments: attachments.map((att: any) => ({
          content: att.content as Buffer,
          contentType: att.contentType || 'application/octet-stream',
          filename: att.filename || 'unknown',
        })),
      };
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Mark messages as read.
   *
   * Single-uid calls return `void` (unchanged). When `uids` is an array, the
   * IMAP server's UID sequence-set is used so all flags flip in one call.
   * Returns a per-uid report — failed UIDs are listed in `errors`, never
   * surfaced as a thrown error, so partial failure is observable.
   */
  async markAsRead(
    accountId: string,
    folderName: string,
    uids: number | number[],
  ): Promise<{ success: boolean; marked: number[]; failed: number[]; errors?: string[] }> {
    return this.flagBatch(accountId, folderName, uids, 'add');
  }

  async markAsUnread(
    accountId: string,
    folderName: string,
    uids: number | number[],
  ): Promise<{ success: boolean; marked: number[]; failed: number[]; errors?: string[] }> {
    return this.flagBatch(accountId, folderName, uids, 'remove');
  }

  /**
   * Add or remove the \\Seen flag on one or many UIDs in one mailbox.
   *
   * For a single UID: returns `marked: [uid]` on success. For an array, all
   * UIDs go into a single sequence-set so we hit the server with one
   * `messageFlagsAdd`/`messageFlagsRemove` call (instead of N) — that's the
   * core of the #106 batch-UIDs performance win.
   *
   * On error, the whole batch fails and the failed uid(s) are reported.
   * imapflow's `messageFlagsAdd`/`messageFlagsRemove` is atomic at the
   * IMAP-server level (one command), so partial-success handling for an
   * array is unnecessary; the IMAP server either flips them all or rejects.
   */
  private async flagBatch(
    accountId: string,
    folderName: string,
    uids: number | number[],
    mode: 'add' | 'remove',
  ): Promise<{ success: boolean; marked: number[]; failed: number[]; errors?: string[] }> {
    const uidList = Array.isArray(uids) ? uids : [uids];
    if (uidList.length === 0) {
      return { success: true, marked: [], failed: [] };
    }

    const client = await this.ensureConnected(accountId);
    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      // imapflow accepts both a single UID/number and an IMAP sequence-set
      // string ("1,2,3" or "1:5"). For an array we join as a sequence-set;
      // for a single uid we pass the number directly (preserves prior shape).
      const target: number | string = uidList.length === 1 ? uidList[0] : uidList.join(',');
      if (mode === 'add') {
        await client.messageFlagsAdd(target, ['\\Seen'], { uid: true });
      } else {
        await client.messageFlagsRemove(target, ['\\Seen'], { uid: true });
      }
      return { success: true, marked: [...uidList], failed: [] };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return {
        success: false,
        marked: [],
        failed: [...uidList],
        errors: [`Failed to ${mode === 'add' ? 'mark as read' : 'mark as unread'} UIDs [${uidList.join(', ')}]: ${message}`],
      };
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  async flagEmail(accountId: string, folderName: string, uid: number): Promise<void> {
    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      await client.messageFlagsAdd(uid, ['\\Flagged'], { uid: true });
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  async unflagEmail(accountId: string, folderName: string, uid: number): Promise<void> {
    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      await client.messageFlagsRemove(uid, ['\\Flagged'], { uid: true });
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  async addKeyword(accountId: string, folderName: string, uid: number, keyword: string): Promise<void> {
    if (isSystemFlag(keyword)) {
      throw new Error(
        `"${keyword}" is a system flag, not a custom keyword. Use the dedicated tool instead ` +
        `(e.g. imap_flag_email for \\Flagged, imap_mark_as_read for \\Seen).`
      );
    }

    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      const result = await client.messageFlagsAdd(uid, [keyword], { uid: true });
      if (!result) {
        throw new Error(`Server did not apply keyword "${keyword}" to email UID ${uid} in ${folderName} (message not found or server rejected the change)`);
      }
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  async removeKeyword(accountId: string, folderName: string, uid: number, keyword: string): Promise<void> {
    if (isSystemFlag(keyword)) {
      throw new Error(
        `"${keyword}" is a system flag, not a custom keyword. Use the dedicated tool instead ` +
        `(e.g. imap_flag_email for \\Flagged, imap_mark_as_read for \\Seen).`
      );
    }

    const client = await this.ensureConnected(accountId);

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      const result = await client.messageFlagsRemove(uid, [keyword], { uid: true });
      if (!result) {
        throw new Error(`Server did not remove keyword "${keyword}" from email UID ${uid} in ${folderName} (message not found or server rejected the change)`);
      }
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Detect the trash folder for an IMAP account.
   *
   * Priority:
   *   1. RFC 6154 SPECIAL-USE `\Trash` flag — the server tells us itself
   *   2. Provider-specific hardcoded path (Gmail's `[Gmail]/Trash`)
   *   3. Fallback list of common trash folder names across locales
   *      (Sherweb FR Exchange uses "Éléments supprimés", not "Trash")
   *
   * Without this, a server like Sherweb would silently fail: messageMove
   * to a non-existent `Trash` folder, deleted counter incremented, but
   * messages never actually leave the source folder.
   */
  private async resolveTrashFolder(accountId: string): Promise<string | null> {
    const client = await this.ensureConnected(accountId);
    const connState = this.connections.get(accountId);
    const isGmail = connState?.account?.host?.includes('gmail') || connState?.account?.host?.includes('google');

    // 1. SPECIAL-USE flag (RFC 6154) — most reliable
    try {
      const folders = await client.list();
      const trash = folders.find((f: any) => f.specialUse === '\\Trash');
      if (trash) return trash.path;

      // 2. Gmail path fallback (special-use may be absent)
      if (isGmail && folders.some((f: any) => f.path === '[Gmail]/Trash')) {
        return '[Gmail]/Trash';
      }

      // 3. Common trash folder names across providers/locales
      const candidates = [
        'Trash',
        'Deleted Items',           // Exchange EN
        'Deleted Messages',         // Apple Mail
        'Éléments supprimés',      // Exchange FR (Sherweb)
        'Eléments supprimés',      // Exchange FR no accent on É
        'Elementos eliminados',     // Exchange ES
        'Gelöschte Elemente',       // Exchange DE
        'Elementi eliminati',       // Exchange IT
        'Papierkorb',               // DE classic
        'Papelera',                 // ES classic
        'Corbeille',                // FR classic
        'INBOX.Trash',              // Courier-IMAP
      ];
      for (const name of candidates) {
        if (folders.some((f: any) => f.path === name)) return name;
      }
    } catch {
      // LIST failed — fall through to legacy default
    }

    // 4. Legacy fallback (preserves old behavior, may still fail loudly now)
    return isGmail ? '[Gmail]/Trash' : 'Trash';
  }

  async deleteEmail(accountId: string, folderName: string, uid: number): Promise<void> {
    const client = await this.ensureConnected(accountId);
    const trashFolder = await this.resolveTrashFolder(accountId);
    if (!trashFolder) {
      throw new Error('Cannot delete: no trash folder detected on this account');
    }

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);
      if (folderName === trashFolder) {
        // Already in Trash, permanently delete
        await client.messageDelete(uid, { uid: true });
      } else {
        // Move to Trash instead of permanent expunge
        await client.messageMove(uid, trashFolder, { uid: true });
      }
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  async bulkDelete(
    accountId: string,
    folderName: string,
    uids: number[],
    chunkSize: number = 50,
    onProgress?: (deleted: number, total: number) => void
  ): Promise<{ deleted: number; failed: number; errors: string[] }> {
    const client = await this.ensureConnected(accountId);
    const trashFolder = await this.resolveTrashFolder(accountId);
    if (!trashFolder) {
      return {
        deleted: 0,
        failed: uids.length,
        errors: ['No trash folder detected on this account'],
      };
    }
    const isAlreadyInTrash = folderName === trashFolder;

    let deleted = 0;
    let failed = 0;
    const errors: string[] = [];

    // Process in chunks to avoid connection issues
    for (let i = 0; i < uids.length; i += chunkSize) {
      const chunk = uids.slice(i, i + chunkSize);

      let lock;
      try {
        // Ensure we're still connected before each chunk
        await this.ensureConnected(accountId);

        lock = await client.getMailboxLock(folderName);

        // Use sequence set for bulk operations
        const uidSet = chunk.join(',');
        if (isAlreadyInTrash) {
          await client.messageDelete(uidSet, { uid: true });
        } else {
          await client.messageMove(uidSet, trashFolder, { uid: true });
        }

        deleted += chunk.length;

        if (onProgress) {
          onProgress(deleted, uids.length);
        }
      } catch (err) {
        failed += chunk.length;
        errors.push(`Failed to delete UIDs ${chunk[0]}-${chunk[chunk.length - 1]}: ${err instanceof Error ? err.message : 'Unknown error'}`);

        // Try to reconnect for next chunk
        const state = this.connections.get(accountId);
        if (state) {
          state.isConnected = false;
        }
      } finally {
        if (lock) {
          lock.release();
        }
      }
    }

    return { deleted, failed, errors };
  }

  /**
   * Move one email or a batch of emails from `folderName` to `targetFolder`.
   *
   * - Single UID (number): returns the existing single-uid shape `{ path,
   *   destination, destinationCreated?, uidMap? }` (unchanged).
   * - Array of UIDs: returns `{ path, destination, destinationCreated?,
   *   results: [{ uid, destination, uidMap? }, …] }`. Per-uid errors are
   *   reported in the result rather than thrown so partial failures are
   *   observable — a single bad UID should not lose the work done for
   *   siblings. `createDestinationIfMissing` is honored once up front.
   */
  async moveEmail(
    accountId: string,
    folderName: string,
    uids: number | number[],
    targetFolder: string,
    options?: { createDestinationIfMissing?: boolean },
  ): Promise<
    | {
        path: string;
        destination: string;
        destinationCreated?: boolean;
        uidMap?: Map<number, number>;
      }
    | MoveEmailBatchResult
  > {
    const isBatch = Array.isArray(uids);
    const uidList = isBatch ? (uids as number[]) : [uids as number];

    const client = await this.ensureConnected(accountId);

    let destinationCreated = false;
    if (options?.createDestinationIfMissing) {
      const exists = await this.folderExists(accountId, targetFolder);
      if (!exists) {
        await this.createFolder(accountId, targetFolder);
        destinationCreated = true;
      }
    }

    let lock;
    try {
      lock = await client.getMailboxLock(folderName);

      // For a batch we move one UID at a time so we can attribute errors
      // per-uid. imapflow's `messageMove` accepts a sequence-set, but a
      // sequence-set either succeeds atomically or fails entirely — a
      // mid-batch failure with no per-uid attribution would be a regression
      // vs the existing single-uid error contract.
      const results: MoveEmailBatchResultItem[] = [];
      let firstResult: { path: string; destination: string; uidMap?: Map<number, number> } | null = null;
      let firstPath = folderName;

      for (const uid of uidList) {
        try {
          const result = await client.messageMove(uid, targetFolder, { uid: true });
          if (!result) {
            throw new Error(`Server returned no result for UID ${uid}`);
          }
          if (!firstResult) {
            firstResult = { path: result.path, destination: result.destination, uidMap: result.uidMap };
            firstPath = result.path;
          }
          const uidMapRecord = result.uidMap ? Object.fromEntries(result.uidMap) : undefined;
          results.push({
            uid,
            destination: result.destination,
            ...(uidMapRecord ? { uidMap: uidMapRecord } : {}),
          });
        } catch (err) {
          if (isBatch) {
            // Per-uid error inside a batch: keep going and report.
            results.push({
              uid,
              destination: targetFolder,
              uidMap: undefined as unknown as Record<number, number>,
            });
            // Annotate the failure on the item by attaching a non-enumerable
            // error? Easier: surface via a separate sibling array — but to
            // keep the public shape tight, throw and let the caller iterate.
            // For #106 we keep the iteration going but record the failure.
            (results[results.length - 1] as any).error =
              err instanceof Error ? err.message : String(err);
          } else {
            // Single-uid failure — preserve prior behavior (throw).
            throw new Error(
              `Failed to move email UID ${uid} from ${folderName} to ${targetFolder}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      }

      if (!isBatch) {
        // Single-uid — keep the legacy shape exactly so existing callers
        // don't see any change.
        return {
          path: firstResult?.path ?? firstPath,
          destination: firstResult?.destination ?? targetFolder,
          destinationCreated: destinationCreated || undefined,
          uidMap: firstResult?.uidMap,
        };
      }

      return {
        path: firstResult?.path ?? firstPath,
        destination: targetFolder,
        destinationCreated: destinationCreated || undefined,
        results,
      };
    } finally {
      if (lock) {
        lock.release();
      }
    }
  }

  /**
   * Copy one or more emails from `folder` to `targetFolder` within the same
   * account with IMAP (UID) COPY. This method never issues MOVE, STORE
   * \Deleted, EXPUNGE or DELETE itself, but some providers turn a COPY into a
   * move server-side (Proton Mail Bridge exclusive folders), so the
   * destination first goes through the copy policy in utils/copy-policy.ts.
   *
   * Refuses (throws ImapOperationError, nothing copied) when source and
   * destination are the same folder, when either folder does not exist, when
   * the policy refuses the destination, or when the server is not recognised
   * and `options.acknowledgeSourceMayChange` is not true. The destination is
   * never created.
   *
   * UIDs are deduplicated and checked against the source folder first, since a
   * UID COPY of a missing UID succeeds silently on most servers. Each present
   * UID is then copied on its own, so every result is attributable:
   * see {@link CopyEmailStatus}. After the first `uncertain` outcome the loop
   * stops and the remaining UIDs are reported `not_attempted`; nothing is
   * retried, because a retry could duplicate a copy that did land.
   */
  async copyEmail(
    accountId: string,
    folder: string,
    uids: number | number[],
    targetFolder: string,
    options: { acknowledgeSourceMayChange?: boolean } = {},
  ): Promise<CopyEmailResult> {
    const uidList = [...new Set(Array.isArray(uids) ? uids : [uids])];
    if (uidList.length === 0) {
      throw new ImapOperationError('no_uids', 'No UIDs given');
    }
    const invalid = uidList.filter(uid => !Number.isSafeInteger(uid) || uid < 1);
    if (invalid.length > 0) {
      throw new ImapOperationError(
        'invalid_uids',
        `UIDs must be positive integers; got ${invalid.slice(0, 5).map(String).join(', ')}`,
      );
    }
    if (uidList.length > MAX_COPY_UIDS) {
      throw new ImapOperationError(
        'too_many_uids',
        `At most ${MAX_COPY_UIDS} UIDs per call (got ${uidList.length}); split them into several calls`,
      );
    }
    const sameFolder = folder === targetFolder || (isInbox(folder) && isInbox(targetFolder));
    if (sameFolder) {
      throw new ImapOperationError(
        'same_folder',
        `Source and destination are both "${folder}"; copying there would duplicate the messages`,
      );
    }

    const client = await this.ensureConnected(accountId);
    const list = await client.list();
    const exists = (path: string) =>
      list.some(f => f.path === path || (isInbox(path) && isInbox(f.path)));
    if (!exists(folder)) {
      throw new ImapOperationError('source_not_found', `Source folder "${folder}" does not exist`);
    }
    const sourceEntry = list.find(f => f.path === folder)
      ?? (isInbox(folder) ? list.find(f => isInbox(f.path)) : undefined);
    if (isNonSelectable({ attributes: Array.from(sourceEntry?.flags ?? []) })) {
      throw new ImapOperationError(
        'source_not_selectable',
        `Source folder "${folder}" cannot hold messages (\\Noselect); pick one of its subfolders`,
      );
    }
    if (isTrashOrJunk(sourceEntry?.specialUse, Array.from(sourceEntry?.flags ?? []))) {
      throw new ImapOperationError(
        'source_is_trash_or_junk',
        `"${folder}" is a Trash or Spam folder, and copying out of it is refused: on some providers (Gmail) the copy ` +
          'takes the message out of Trash or Spam instead of leaving it there. To restore a message, move it with ' +
          'imap_move_email first, then copy it from its new folder.',
      );
    }
    if (!exists(targetFolder)) {
      throw new ImapOperationError(
        'destination_not_found',
        `Destination folder "${targetFolder}" does not exist; create it first with imap_create_folder`,
      );
    }

    // Copy policy: refuse system folders (by special-use role, from the
    // parsed specialUse or the LIST flags) and destinations the provider's
    // rule marks as exclusive; for providers without a copyBehavior require
    // the caller's acknowledgment. Runs before the lock, so nothing is sent on
    // refusal.
    const account = this.connections.get(accountId)?.account;
    const provider = account ? resolveAccountProvider(account) : undefined;
    const destinationEntry = list.find(f => f.path === targetFolder)
      ?? (isInbox(targetFolder) ? list.find(f => isInbox(f.path)) : undefined);
    const verdict = classifyCopyDestination({
      providerName: provider?.displayName,
      behavior: provider?.copyBehavior,
      destination: targetFolder,
      specialUse: destinationEntry?.specialUse,
      attributes: Array.from(destinationEntry?.flags ?? []),
    });
    let copyRule: CopyRule;
    if (verdict.kind === 'refused') {
      throw new ImapOperationError(verdict.reason, verdict.message);
    } else if (verdict.kind === 'label_destination') {
      copyRule = 'label_destination';
    } else if (options.acknowledgeSourceMayChange === true) {
      copyRule = 'acknowledged';
    } else {
      throw new ImapOperationError(
        'preservation_unverified',
        (provider ? `Copy behaviour on ${provider.displayName} has not been verified. ` : 'This account\'s provider is not identified (see the account\'s provider setting). ') +
          'Standard IMAP COPY keeps the original in place, ' +
          'but some providers treat folders as exclusive locations and move the message instead. ' +
          'Call again with acknowledgeSourceMayChange: true only if it is acceptable that the original might leave ' +
          `"${folder}"; otherwise do not copy.`,
      );
    }

    const lock = await client.getMailboxLock(folder);
    try {
      // Which of the requested UIDs are actually in the source folder.
      const present = new Set<number>();
      for await (const msg of client.fetch(uidList.join(','), { uid: true }, { uid: true })) {
        present.add(msg.uid);
      }

      const results: CopyEmailResultItem[] = [];
      let stopped = false;
      for (const uid of uidList) {
        if (stopped) {
          results.push({
            uid,
            status: 'not_attempted',
            error: 'Skipped because an earlier copy had an uncertain outcome',
          });
          continue;
        }
        if (!present.has(uid)) {
          results.push({ uid, status: 'failed', error: `UID ${uid} not found in "${folder}"` });
          continue;
        }

        let result: { uidMap?: Map<number, number> } | false | undefined;
        try {
          result = await client.messageCopy(uid, targetFolder, { uid: true });
        } catch (err) {
          // imapflow throws here only when the connection is already gone.
          results.push({ uid, status: 'uncertain', error: uncertainCopyError(err) });
          stopped = true;
          continue;
        }

        if (result) {
          const uidMap = result.uidMap && result.uidMap.size > 0
            ? Object.fromEntries(result.uidMap)
            : undefined;
          results.push({ uid, status: 'copied', ...(uidMap ? { uidMap } : {}) });
        } else if (client.usable) {
          // imapflow swallows a NO/BAD and returns false; the connection is
          // still up, so the server answered and refused this copy.
          results.push({ uid, status: 'failed', error: 'The server refused the copy' });
        } else {
          results.push({ uid, status: 'uncertain', error: uncertainCopyError() });
          stopped = true;
        }
      }

      return { source: folder, destination: targetFolder, provider: provider?.id ?? null, copyRule, results };
    } finally {
      lock.release();
    }
  }

  async folderExists(accountId: string, folderPath: string): Promise<boolean> {
    const client = await this.ensureConnected(accountId);
    const list = await client.list();
    return list.some(f => f.path === folderPath);
  }

  async createFolder(
    accountId: string,
    folderPath: string,
  ): Promise<{ path: string; created: boolean; alreadyExisted: boolean }> {
    const client = await this.ensureConnected(accountId);
    try {
      const result = await client.mailboxCreate(folderPath);
      const path = (result && typeof result === 'object' && 'path' in result) ? (result as any).path : folderPath;
      const created = (result && typeof result === 'object' && 'created' in result) ? Boolean((result as any).created) : true;
      return {
        path,
        created,
        alreadyExisted: !created,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // ImapFlow throws on already-existing mailboxes; treat that as a non-error.
      if (/already exists|exists/i.test(message)) {
        return { path: folderPath, created: false, alreadyExisted: true };
      }
      throw new Error(`Failed to create folder "${folderPath}": ${message}`);
    }
  }

  /**
   * Find messages in `searchFolder` that belong to the same conversation
   * threads as messages already in `sourceFolder`.
   *
   * Returns `{ messageIds, uids }` and — when `options.includeBody` is true —
   * an additional `messages` array with full body for each matched UID,
   * formatted like `imap_get_email` (markdown by default). `searchReferences`
   * is honored as before (default true).
   *
   * Backwards-compatible: when `includeBody` is omitted, the returned shape
   * is identical to the previous version.
   */
  async findThreadMessages(
    accountId: string,
    sourceFolder: string,
    searchFolder: string,
    options?: { searchReferences?: boolean; includeBody?: boolean; bodyFormat?: EmailBodyFormat; bodyMaxLength?: number },
  ): Promise<{
    messageIds: string[];
    uids: number[];
    messages?: Array<EmailMessage & {
      textContent?: string;
      htmlContent?: string;
      markdownContent?: string;
      bodyFormat: EmailBodyFormat;
    }>;
  }> {
    const client = await this.ensureConnected(accountId);
    const includeReferences = options?.searchReferences !== false;
    const includeBody = options?.includeBody === true;
    const bodyMaxLength = options?.bodyMaxLength ?? DEFAULT_BODY_MAX_LENGTH;
    const bodyFormat = options?.bodyFormat ?? DEFAULT_BODY_FORMAT;

    // 1) Collect Message-IDs from sourceFolder
    const messageIds: string[] = [];
    let lock = await client.getMailboxLock(sourceFolder);
    try {
      const allUids = await this.searchUids(client, {}, true);
      if (allUids && allUids.length > 0) {
        for await (const msg of client.fetch(allUids, { uid: true, envelope: true }, { uid: true })) {
          if (msg.envelope?.messageId) {
            messageIds.push(msg.envelope.messageId);
          }
        }
      }
    } finally {
      lock.release();
    }

    if (messageIds.length === 0) {
      return { messageIds: [], uids: [] };
    }

    // 2) For each Message-ID, search In-Reply-To (and optionally References) in searchFolder
    const foundUids = new Set<number>();
    lock = await client.getMailboxLock(searchFolder);
    try {
      if (await this.searchIsBroken(client)) {
        // The server's SEARCH is broken (#138): one HEADER search per
        // Message-ID would only return nothing N times. Match In-Reply-To /
        // References client-side over the fetched headers instead.
        const wanted = new Set(messageIds.map(id => this.normalizeMessageId(id)).filter(Boolean));
        const headerNames = includeReferences ? ['in-reply-to', 'references'] : ['in-reply-to'];
        for await (const msg of client.fetch('1:*', { uid: true, headers: headerNames })) {
          if (!msg.headers) continue;
          const headers = parseRawHeaders(msg.headers);
          const referenced = [
            ...extractMessageIds(headers['in-reply-to']),
            ...(includeReferences ? extractMessageIds(headers['references']) : []),
          ];
          if (referenced.some(id => wanted.has(id))) {
            foundUids.add(msg.uid);
          }
        }
      } else {
        for (const msgId of messageIds) {
          try {
            const inReplyMatches = await client.search(
              { header: { 'in-reply-to': msgId } as any },
              { uid: true },
            );
            for (const uid of inReplyMatches || []) foundUids.add(uid);

            if (includeReferences) {
              const refMatches = await client.search(
                { header: { 'references': msgId } as any },
                { uid: true },
              );
              for (const uid of refMatches || []) foundUids.add(uid);
            }
          } catch {
            // Skip per-message errors so one bad search doesn't kill the whole sweep
          }
        }
      }
    } finally {
      lock.release();
    }

    const sortedUids = Array.from(foundUids).sort((a, b) => a - b);

    if (!includeBody || sortedUids.length === 0) {
      return { messageIds, uids: sortedUids };
    }

    // 3) Optionally fetch envelopes + body for each found UID in one round-trip.
    // Caller-side: the body is rendered with the same `bodyFormat` as
    // `imap_get_email`, capped by `bodyMaxLength` (default 10000).
    const messages: Array<EmailMessage & {
      textContent?: string;
      htmlContent?: string;
      markdownContent?: string;
      bodyFormat: EmailBodyFormat;
    }> = [];
    lock = await client.getMailboxLock(searchFolder);
    try {
      const fetchQuery: any = {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        source: true,
      };
      for await (const msg of client.fetch(sortedUids, fetchQuery, { uid: true })) {
        const flags = Array.from(msg.flags || []) as string[];
        const base: EmailMessage = {
          uid: msg.uid,
          date: new Date(msg.internalDate || msg.envelope?.date || Date.now()),
          from: msg.envelope?.from?.[0] ? this.formatAddress(msg.envelope.from[0]) : '',
          to: msg.envelope?.to?.map((addr: any) => this.formatAddress(addr)) || [],
          subject: msg.envelope?.subject || '',
          messageId: msg.envelope?.messageId || '',
          inReplyTo: msg.envelope?.inReplyTo,
          flags,
          customKeywords: flags.filter(f => !isSystemFlag(f)),
        };
        if (!msg.source) {
          messages.push({ ...base, bodyFormat });
          continue;
        }
        try {
          const rendered = await this.buildEmailContentFromSource(msg.uid, msg.source, msg.flags, {
            bodyFormat,
            bodyMaxLength,
            includeAttachmentText: false,
          });
          messages.push(this.mergeBodyIntoMessage(base, rendered, bodyFormat));
        } catch {
          messages.push({ ...base, bodyFormat });
        }
      }
    } finally {
      lock.release();
    }

    return { messageIds, uids: sortedUids, messages };
  }

  /**
   * Append a sent message to the account's Sent folder.
   *
   * Resolution order: explicit `sentFolderOverride` (the account's configured
   * `sentFolder`) → SPECIAL-USE `\Sent` flag → localized-name fallback list.
   * Returns a structured result so callers can report *why* a save failed
   * instead of a bare `false` (issue #125).
   */
  async appendToSentFolder(accountId: string, rawMessage: Buffer | string, sentFolderOverride?: string): Promise<SentSaveResult> {
    const sentFolderNames = [
      // English / standard
      'Sent Messages', 'Sent', 'INBOX.Sent', 'Sent Items', 'Sent Mail', '[Gmail]/Sent Mail',
      // French (Outlook / Exchange / Sherweb)
      'Éléments envoyés', 'Eléments envoyés', 'Messages envoyés',
      // German
      'Gesendet', 'Gesendete Elemente', 'Gesendete Objekte', '[Gmail]/Gesendet',
      // Spanish
      'Enviados', 'Elementos enviados',
      // Portuguese
      'Enviados', 'Itens Enviados',
      // Italian
      'Inviati', 'Posta inviata',
      // Dutch
      'Verzonden', 'Verzonden items',
    ];

    let folder = sentFolderOverride;
    if (!folder) {
      folder = await this.findSpecialUseFolder(accountId, '\\Sent', sentFolderNames);
    }
    if (!folder) {
      const error = 'No Sent folder found: the server advertises no \\Sent SPECIAL-USE folder and no folder matched the known localized names. '
        + 'Use imap_list_folders to find the right folder and set it as the account\'s sentFolder (imap_update_account).';
      console.warn(`[IMAP] ${error} (account ${accountId}; names tried: ${sentFolderNames.join(', ')})`);
      return { saved: false, error };
    }

    try {
      const client = await this.ensureConnected(accountId);
      await client.append(folder, rawMessage, ['\\Seen']);
      return { saved: true, folder };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[IMAP] Failed to append sent copy to "${folder}": ${reason}`);
      const hint = sentFolderOverride
        ? ' The account\'s configured sentFolder may not exist on the server — check it with imap_list_folders.'
        : '';
      return { saved: false, folder, error: `Failed to append to "${folder}": ${reason}.${hint}` };
    }
  }

  async findFolderByNames(accountId: string, candidates: string[]): Promise<string | undefined> {
    const folders = await this.listFolders(accountId);
    return folders.find(f => candidates.includes(f.name))?.name;
  }

  /**
   * Find a folder by IMAP SPECIAL-USE flag (RFC 6154) first, with fallback
   * to a list of localized folder names.
   *
   * SPECIAL-USE flags (\Sent, \Drafts, \Trash, \Junk, \Archive) are language-
   * independent and work with any IMAP server that advertises them. This
   * resolves localized folder names (e.g. "Éléments envoyés" on Sherweb /
   * Outlook FR) without needing to hardcode every language.
   *
   * Fallback to name list keeps backward compatibility with older servers
   * that don't advertise SPECIAL-USE flags.
   */
  async findSpecialUseFolder(
    accountId: string,
    specialUseFlag: string,
    fallbackNames: string[],
  ): Promise<string | undefined> {
    const folders = await this.listFolders(accountId);
    const target = specialUseFlag.toLowerCase();

    // Priority 1: imapflow's parsed specialUse field (RFC 6154 — language-
    // independent, most reliable). imapflow derives this from the LIST
    // SPECIAL-USE response and exposes it per mailbox.
    const specialUseMatch = folders.find(f => f.specialUse?.toLowerCase() === target);
    if (specialUseMatch) {
      return specialUseMatch.name;
    }

    // Priority 2: raw SPECIAL-USE flag in the mailbox attributes, for servers
    // that advertise it as a LIST flag but where imapflow didn't map it.
    const flagMatch = folders.find(f =>
      f.attributes.some(a => typeof a === 'string' && a.toLowerCase() === target)
    );
    if (flagMatch) {
      return flagMatch.name;
    }

    // Priority 3: localized name match (fallback for older servers that don't
    // advertise SPECIAL-USE at all).
    return folders.find(f => fallbackNames.includes(f.name))?.name;
  }

  async findDraftsFolder(accountId: string): Promise<string | undefined> {
    const draftsFolderNames = [
      // English
      'Drafts', 'Draft', 'INBOX.Drafts', 'INBOX.Draft', '[Gmail]/Drafts',
      // French
      'Brouillons',
      // German
      'Entwürfe',
      // Spanish
      'Borradores',
      // Portuguese
      'Rascunhos',
      // Italian
      'Bozze',
      // Dutch
      'Concepten',
    ];
    return this.findSpecialUseFolder(accountId, '\\Drafts', draftsFolderNames);
  }

  async appendMessage(accountId: string, folder: string, rawMessage: Buffer | string, flags?: string[]): Promise<boolean> {
    const client = await this.ensureConnected(accountId);
    try {
      await client.append(folder, rawMessage, flags ?? []);
      return true;
    } catch (err) {
      console.error(`[IMAP] Failed to append to ${folder}:`, err instanceof Error ? err.message : err);
      return false;
    }
  }

  async testConnection(account: ImapAccount): Promise<{ success: boolean; folders?: string[]; messageCount?: number; error?: string }> {
    const testClient = new ImapFlow({
      host: account.host,
      port: account.port,
      secure: account.tls,
      // Validate the certificate against the host we actually dial; see connect().
      tls: { host: account.host },
      // See connect() — allowStartTLS: false opts out of the opportunistic upgrade.
      ...(account.allowStartTLS === false ? { doSTARTTLS: false } : {}),
      auth: {
        user: account.user,
        pass: account.password,
        loginMethod: account.loginMethod,
      },
      logger: false,
    });

    try {
      await testClient.connect();

      // List folders
      const folderList = await testClient.list();
      const folders = folderList.map(f => f.path);

      // Get INBOX message count
      let messageCount = 0;
      try {
        const inbox = await testClient.status('INBOX', { messages: true });
        messageCount = (inbox && inbox.messages) || 0;
      } catch {
        // INBOX might not exist or have different name
      }

      await testClient.logout();

      return {
        success: true,
        folders,
        messageCount,
      };
    } catch (err) {
      return {
        success: false,
        error: enrichConnectionError(err, account.host),
      };
    }
  }

  private buildSearchQuery(criteria: SearchCriteria): any {
    const query: any = {};

    if (criteria.from) {
      query.from = criteria.from;
    }
    if (criteria.to) {
      query.to = criteria.to;
    }
    if (criteria.subject) {
      query.subject = criteria.subject;
    }
    if (criteria.body) {
      query.body = criteria.body;
    }
    if (criteria.since) {
      query.since = criteria.since;
    }
    if (criteria.before) {
      query.before = criteria.before;
    }
    if (criteria.seen !== undefined) {
      query.seen = criteria.seen;
    }
    if (criteria.flagged !== undefined) {
      query.flagged = criteria.flagged;
    }
    if (criteria.answered !== undefined) {
      query.answered = criteria.answered;
    }
    if (criteria.draft !== undefined) {
      query.draft = criteria.draft;
    }
    if (criteria.messageId) {
      // Apple-hosted IMAP only matches the FULL bracketed Message-ID; Gmail
      // accepts either. Send the bracketed form (works on both); callers verify
      // exact equality against the fetched envelope.messageId afterwards.
      query.header = { 'message-id': this.bracketMessageId(criteria.messageId) };
    }
    if (criteria.keywords && criteria.keywords.length > 0) {
      for (const keyword of criteria.keywords) {
        if (isSystemFlag(keyword)) {
          throw new Error(
            `"${keyword}" is a system flag, not a custom keyword. Use the dedicated params instead ` +
            `(e.g. flagged for \\Flagged, seen for \\Seen).`
          );
        }
      }
      // imapflow's `keyword` field only accepts a single string, so an OR
      // across multiple keywords is composed via imapflow's `or` (binary-tree
      // expanded internally, so any number of operands is supported).
      if (criteria.keywords.length === 1) {
        query.keyword = criteria.keywords[0];
      } else {
        query.or = criteria.keywords.map(keyword => ({ keyword }));
      }
    }
    if (criteria.unKeywords && criteria.unKeywords.length > 0) {
      for (const keyword of criteria.unKeywords) {
        if (isSystemFlag(keyword)) {
          throw new Error(
            `"${keyword}" is a system flag, not a custom keyword. Use the dedicated params instead ` +
            `(e.g. flagged for \\Flagged, seen for \\Seen).`
          );
        }
      }
      if (criteria.unKeywords.length === 1) {
        query.unKeyword = criteria.unKeywords[0];
      } else {
        // imapflow's `unKeyword` field only accepts a single string, so
        // excluding multiple keywords ANDs cleanly via De Morgan's law:
        // NOT (has k1 OR has k2 OR ...) == has none of k1, k2, ...
        query.not = { or: criteria.unKeywords.map(keyword => ({ keyword })) };
      }
    }

    // If no criteria, search all
    if (Object.keys(query).length === 0) {
      return { all: true };
    }

    return query;
  }

  private normalizeMessageId(id: string | undefined | null): string {
    if (!id) return '';
    return id.trim().replace(/^<+/, '').replace(/>+$/, '').trim().toLowerCase();
  }

  /** Full bracketed Message-ID for IMAP HEADER search (case preserved). */
  private bracketMessageId(id: string | undefined | null): string {
    const bare = String(id || '').trim().replace(/^<+/, '').replace(/>+$/, '').trim();
    return bare ? `<${bare}>` : '';
  }

  private flattenFolders(folders: Folder[]): Folder[] {
    const out: Folder[] = [];
    for (const f of folders) {
      out.push(f);
      if (f.children?.length) out.push(...this.flattenFolders(f.children));
    }
    return out;
  }

  /**
   * Folder search order for findEmailByMessageId. Gmail: the \All mailbox
   * ([Gmail]/All Mail) holds every message regardless of label, so it alone
   * finds archived/moved mail (\All excludes Trash/Spam, included explicitly).
   * Generic IMAP: INBOX → \Archive → \Sent → remaining selectable folders.
   */
  private async resolveFolderSearchOrder(accountId: string): Promise<string[]> {
    const flat = this.flattenFolders(await this.listFolders(accountId));
    const hasFlag = (f: Folder, flag: string) =>
      (f.attributes || []).some(a => a.toLowerCase() === flag.toLowerCase());

    const allMail = flat.find(f => hasFlag(f, '\\All'));
    if (allMail) {
      return [
        allMail.name,
        flat.find(f => hasFlag(f, '\\Trash'))?.name,
        flat.find(f => hasFlag(f, '\\Junk'))?.name,
      ].filter(Boolean) as string[];
    }

    const order: string[] = [];
    const pushOnce = (name?: string) => {
      if (name && !order.includes(name)) order.push(name);
    };
    pushOnce(flat.find(f => f.name.toUpperCase() === 'INBOX')?.name);
    pushOnce(flat.find(f => hasFlag(f, '\\Archive'))?.name);
    pushOnce(flat.find(f => hasFlag(f, '\\Sent'))?.name);
    for (const f of flat) {
      if (hasFlag(f, '\\Noselect')) continue;
      pushOnce(f.name);
    }
    return order;
  }

  /**
   * Locate a message by its RFC822 Message-ID across folders and return its
   * current { folder, uid }. Robust to the message having been moved/archived
   * (IMAP UIDs are folder-relative). Returns found:false if nowhere located.
   */
  async findEmailByMessageId(
    accountId: string,
    messageId: string,
    folders?: string[],
  ): Promise<EmailLocation> {
    const target = this.normalizeMessageId(messageId);
    if (!target) return { found: false, foldersSearched: [] };

    const MAX_FOLDERS = 25;
    const order = (folders && folders.length > 0
      ? folders
      : await this.resolveFolderSearchOrder(accountId)
    ).slice(0, MAX_FOLDERS);

    const foldersSearched: string[] = [];
    for (const folder of order) {
      foldersSearched.push(folder);
      let candidates: EmailMessage[];
      try {
        candidates = await this.searchEmails(accountId, folder, { messageId });
      } catch {
        // Unselectable (\Noselect) or vanished folder — skip.
        continue;
      }
      for (const msg of candidates) {
        // HEADER search is substring-matched; reject false-positives.
        if (this.normalizeMessageId(msg.messageId) === target) {
          return {
            found: true,
            folder,
            uid: msg.uid,
            messageId: msg.messageId,
            subject: msg.subject,
            from: msg.from,
            date: msg.date,
            flags: msg.flags,
            customKeywords: msg.customKeywords,
            foldersSearched,
          };
        }
      }
    }
    return { found: false, foldersSearched };
  }
}