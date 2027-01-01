import { closeSync, constants, fstatSync, openSync, readSync } from 'fs';

/** A file above either limit is refused as a whole. */
export const SPAM_DOMAINS_FILE_LIMITS = {
  maxBytes: 16 * 1024 * 1024,
  maxEntries: 500_000,
};

const LABEL = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/;

/**
 * The domain name of one line, or null for comments, empty lines and anything
 * that is no domain name. The length is checked before any pattern runs.
 */
function domainOfLine(line: string): string | null {
  const comment = line.indexOf('#');
  let name = (comment === -1 ? line : line.slice(0, comment)).trim();
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (name.length === 0 || name.length > 253) return null;

  const labels = name.toLowerCase().split('.');
  if (labels.length < 2 || /^\d+$/.test(labels[labels.length - 1])) return null; // no dot, or an IP address
  return labels.every(label => label.length <= 63 && LABEL.test(label)) ? labels.join('.') : null;
}

/**
 * Domain names of a list with one name per line, in one pass over the text.
 * Throws when there are more than `maxEntries` different names, or none.
 */
export function parseSpamDomains(text: string): Set<string> {
  const domains = new Set<string>();
  for (let start = 0; start < text.length;) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const domain = domainOfLine(text.slice(start, end));
    if (domain) domains.add(domain);
    if (domains.size > SPAM_DOMAINS_FILE_LIMITS.maxEntries) {
      throw new Error(`more than ${SPAM_DOMAINS_FILE_LIMITS.maxEntries} domains`);
    }
    start = end + 1;
  }
  if (domains.size === 0) throw new Error('no domain names in it');
  return domains;
}

/**
 * The user's own list of spam domains (IMAP_SPAM_DOMAINS_FILE). The server only
 * reads the file: getting it and keeping it up to date is up to the user.
 *
 * `refresh()` reads it again when its modification time or size has changed. If
 * that fails for any reason, the last good list stays in use and the problem
 * goes to stderr, once until it changes. It never throws.
 */
export class SpamDomainsFile {
  private domains: Set<string> = new Set();
  private version = '';
  private problem = '';

  constructor(private readonly path: string) {
    this.refresh();
  }

  has(domain: string): boolean {
    return this.domains.has(domain);
  }

  refresh(): void {
    try {
      const text = this.readIfChanged();
      if (text === null) return;
      this.domains = parseSpamDomains(text);
      this.problem = '';
    } catch (error) {
      const problem = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      if (problem === this.problem) return;
      this.problem = problem;
      console.error(`[spam] IMAP_SPAM_DOMAINS_FILE not loaded (${problem}), ${this.domains.size} domains of the last good read stay in use`);
    }
  }

  /** The text of the file, or null when it is the version that was read last. */
  private readIfChanged(): string | null {
    // O_NONBLOCK: opening a named pipe must not hang the server.
    const fd = openSync(this.path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('not a regular file');
      const version = `${stat.mtimeMs}:${stat.size}`;
      if (version === this.version) return null;
      if (stat.size > SPAM_DOMAINS_FILE_LIMITS.maxBytes) {
        this.version = version; // refused until it changes
        throw new Error(`larger than ${SPAM_DOMAINS_FILE_LIMITS.maxBytes} bytes`);
      }

      const buffer = Buffer.allocUnsafe(stat.size);
      let length = 0;
      while (length < stat.size) {
        const count = readSync(fd, buffer, length, stat.size - length, null);
        if (count === 0) break;
        length += count;
      }
      this.version = version; // only now: a failed read is tried again
      return buffer.toString('utf8', 0, length);
    } finally {
      closeSync(fd);
    }
  }
}
