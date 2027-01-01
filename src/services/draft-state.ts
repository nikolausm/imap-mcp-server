import { createHash, randomUUID } from 'node:crypto';
import { access, link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import type { DraftReference } from './draft-identity.js';
export { draftIdentity, draftHash, type DraftReference } from './draft-identity.js';

export interface SendAttempt {
  draft: DraftReference;
  contentHash: string;
  messageId: string;
  startedAt: string;
  state: 'prepared' | 'failed' | 'uncertain' | 'confirmed' | 'partial';
  acceptedRecipients?: string[];
  rejectedRecipients?: string[];
  cleanup?: 'marked' | 'pending';
  sentCopy?: unknown;
  statusCleanup?: StatusCleanup;
}
export interface StatusCopy {
  mailbox: string;
  uid: number;
  uidValidity: string;
  contentHash: string;
  flags: string[];
  labels?: string[];
  emailId?: string;
  threadId?: string;
}
/** Audit of a Draft-status removal. Any state other than verified blocks a repeat store. */
export interface StatusCleanup {
  state: 'started' | 'uncertain' | 'verified';
  operation: 'gmail-label' | 'imap-flag';
  startedAt: string;
  finishedAt?: string;
  before: StatusCopy;
  sent: StatusCopy;
  reason?: string;
  problems?: string[];
}

/** Metadata only. Exclusive durable claims survive crashes; no automatic retry or expiry. */
export class DraftJournal {
  constructor(readonly directory = join(homedir(), '.imap-mcp', 'draft-attempts')) {}
  private key(ref: DraftReference) {
    return createHash('sha256').update(JSON.stringify([ref.accountId, ref.mailbox, ref.uidValidity, ref.uid])).digest('hex');
  }
  private path(ref: DraftReference) { return join(this.directory, this.key(ref) + '.json'); }
  private logicalPath(accountId: string, messageId: string | null, contentHash: string) {
    const key = createHash('sha256').update(JSON.stringify([accountId, messageId || contentHash])).digest('hex');
    return join(this.directory, key + '.message');
  }
  private async syncDirectory(path = this.directory) {
    const dir = await open(path, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
  private async ensureDirectory() {
    const firstCreated = await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (firstCreated) {
      // Persist directory entries too, including the first journal creation.
      const stop = dirname(firstCreated);
      for (let path = this.directory; ; path = dirname(path)) {
        await this.syncDirectory(path);
        if (path === stop) break;
      }
    }
  }
  async get(ref: DraftReference): Promise<SendAttempt | null> {
    try { return JSON.parse(await readFile(this.path(ref), 'utf8')); }
    catch (e: any) { if (e.code === 'ENOENT') return null; throw e; }
  }
  /** Attempt for this Message-ID (or content) journaled under any reference. */
  async getLogical(accountId: string, messageId: string | null, contentHash: string): Promise<SendAttempt | null> {
    try {
      const original: SendAttempt = JSON.parse(await readFile(this.logicalPath(accountId, messageId, contentHash), 'utf8'));
      const current = await this.get(original.draft);
      return current && this.sameAttempt(current, original) ? current : original;
    } catch (e: any) { if (e.code === 'ENOENT') return null; throw e; }
  }
  // Publish complete, fsynced JSON atomically. Readers never observe an empty
  // or partially-written claim, including simultaneous attempts on copied UIDs.
  private async createExclusive(path: string, value: SendAttempt) {
    const tmp = path + '.' + randomUUID();
    const file = await open(tmp, 'wx', 0o600);
    try {
      try { await file.writeFile(JSON.stringify(value)); await file.sync(); }
      finally { await file.close(); }
      await link(tmp, path); // EEXIST does not modify the existing owner
      await this.syncDirectory();
    } finally { try { await unlink(tmp); } catch { /* retain safe temporary metadata */ } }
  }
  private sameAttempt(a: SendAttempt, b: SendAttempt) {
    return this.key(a.draft) === this.key(b.draft) && a.startedAt === b.startedAt &&
      a.contentHash === b.contentHash && a.messageId === b.messageId;
  }
  async claim(attempt: SendAttempt) {
    await this.ensureDirectory();
    const existing = await this.get(attempt.draft);
    if (existing) return existing;
    // Reserve the logical message FIRST. A duplicate cannot strand a new UID
    // record. A crash before the per-UID record is published still fails closed.
    const logicalPath = this.logicalPath(attempt.draft.accountId, attempt.draft.messageId, attempt.contentHash);
    try { await this.createExclusive(logicalPath, attempt); }
    catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      const original: SendAttempt = JSON.parse(await readFile(logicalPath, 'utf8'));
      const current = await this.get(original.draft);
      return current && this.sameAttempt(current, original) ? current : original;
    }
    await this.createExclusive(this.path(attempt.draft), attempt);
    return null;
  }
  /** Only an explicitly confirmed pre-submission failure is releasable.
   * Keep an immutable audit copy and never delete a different logical owner.
   * Called under the original UID lock, not for prepared/partial/uncertain sends.
   */
  async releaseFailed(ref: DraftReference, contentHash: string) {
    return this.exclusive(ref, async () => {
      const attempt = await this.get(ref);
      if (!attempt || attempt.state !== 'failed' || attempt.contentHash !== contentHash ||
          attempt.draft.messageId !== ref.messageId || this.key(attempt.draft) !== this.key(ref) ||
          attempt.acceptedRecipients?.length || attempt.rejectedRecipients?.length ||
          attempt.cleanup || attempt.sentCopy || attempt.statusCleanup) {
        throw new Error('Only an exact failed pre-submission attempt without delivery evidence can be released');
      }
      const logicalPath = this.logicalPath(ref.accountId, ref.messageId, contentHash);
      let logical: SendAttempt | null = null;
      try { logical = JSON.parse(await readFile(logicalPath, 'utf8')); }
      catch (e: any) { if (e.code !== 'ENOENT') throw e; }
      await this.createExclusive(this.path(ref) + '.released.' + randomUUID(), attempt);
      // If a prior release stopped after removing its claim, another UID may
      // already own this logical key. Leave that owner completely untouched.
      if (logical && this.sameAttempt(logical, attempt)) {
        await unlink(logicalPath);
        await this.syncDirectory();
      }
      await unlink(this.path(ref));
      await this.syncDirectory();
      return { released: true, message: 'Failed pre-submission attempt archived. Review the current draft before any new send.' };
    });
  }
  async record(attempt: SendAttempt) {
    const tmp = this.path(attempt.draft) + '.' + randomUUID();
    const file = await open(tmp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(attempt)); await file.sync(); }
    finally { await file.close(); }
    await rename(tmp, this.path(attempt.draft));
    await this.syncDirectory();
  }
  async isLocked(ref: DraftReference) {
    try { await access(join(this.directory, this.key(ref) + '.lock')); return true; }
    catch (e: any) { if (e.code === 'ENOENT') return false; throw e; }
  }
  async exclusive<T>(ref: DraftReference, operation: () => Promise<T>): Promise<T> {
    await this.ensureDirectory();
    const lockPath = join(this.directory, this.key(ref) + '.lock');
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (e: any) {
      if (e.code === 'EEXIST') throw new Error('Draft operation already active or interrupted; reconcile the local lock before proceeding.');
      throw e;
    }
    try { return await operation(); }
    finally {
      // Cleanup failure must not conceal a confirmed send result. A retained
      // lock fails closed on subsequent calls and requires operator recovery.
      try { await lock.close(); await unlink(lockPath); } catch { /* stale lock */ }
    }
  }
}
