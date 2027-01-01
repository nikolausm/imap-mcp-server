import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SpamService } from '../src/services/spam-service.js';
import { spamTools } from '../src/tools/spam-tools.js';
import { SPAM_DOMAINS_FILE_LIMITS, SpamDomainsFile, parseSpamDomains } from '../src/utils/spam-domains-file.js';

/**
 * Covers IMAP_SPAM_DOMAINS_FILE (issue #262): a local list file that only
 * imap_check_spam uses. Nothing here touches the network or a mail server.
 */
let dir: string;
let path: string;
let stderr: ReturnType<typeof vi.spyOn>;
let tick = 0;

/** Write the list and give it a modification time no earlier version had. */
function write(text: string): void {
  writeFileSync(path, text);
  const time = new Date(Date.UTC(2027, 0, 1) + ++tick * 1000);
  utimesSync(path, time, time);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'spam-domains-'));
  path = join(dir, 'domains.txt');
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('parseSpamDomains', () => {
  it('normalizes names and skips comments and empty lines', () => {
    const text = '\uFEFFFirst.Example\r\n# comment\r\n\r\n  second.example.  \r\nthird.example # note\r\nfirst.example\r\nxn--bcher-kva.example\n_dmarc.a-b.example';
    expect([...parseSpamDomains(text)]).toEqual([
      'first.example', 'second.example', 'third.example', 'xn--bcher-kva.example', '_dmarc.a-b.example',
    ]);
  });

  it('skips lines that are no domain names', () => {
    const label = 'a'.repeat(64);
    const text = [
      'localhost', '192.0.2.1', '0.0.0.0 hosts.example', 'https://url.example/', 'user@mail.example', '*.wild.example',
      '-a.example', 'a-.example', 'a..example', '.example', '..', `${label}.example`, `${'a.'.repeat(127)}example`,
      'b\u00fccher.example', 'two.example three.example', 'valid.example',
    ].join('\n');
    expect([...parseSpamDomains(text)]).toEqual(['valid.example']);
  });

  it('takes the greatest allowed number of domains and refuses one more', () => {
    const names = Array.from({ length: SPAM_DOMAINS_FILE_LIMITS.maxEntries }, (_, i) => `d${i}.example`).join('\n');
    expect(parseSpamDomains(names).size).toBe(SPAM_DOMAINS_FILE_LIMITS.maxEntries);
    expect(parseSpamDomains(`${names}\nd0.example`).size).toBe(SPAM_DOMAINS_FILE_LIMITS.maxEntries);
    expect(() => parseSpamDomains(`${names}\none-more.example`)).toThrow('more than 500000 domains');
  }, 30_000);

  it.each([
    ['one long name', 'a'],
    ['one long dotted name', 'a.'],
    ['one long line of spaces', ' '],
    ['one long line of comment signs', '#'],
    ['empty lines only', '\n'],
    ['short lines without a domain', 'a-\n'],
  ])('stays linear for the largest file: %s', (_name, unit) => {
    const text = unit.repeat(SPAM_DOMAINS_FILE_LIMITS.maxBytes / unit.length);
    const start = performance.now();
    expect(() => parseSpamDomains(text)).toThrow('no domain names');
    expect(performance.now() - start).toBeLessThan(5000);
  }, 30_000);
});

describe('SpamDomainsFile', () => {
  it('reads the file at start and again only when it has changed', () => {
    write('old.example');
    const list = new SpamDomainsFile(path);
    expect(list.has('old.example')).toBe(true);

    // Same size and modification time: taken for the same version.
    const { mtime } = statSync(path);
    writeFileSync(path, 'odd.example');
    utimesSync(path, mtime, mtime);
    list.refresh();
    expect(list.has('old.example')).toBe(true);

    write('new.example');
    list.refresh();
    expect(list.has('old.example')).toBe(false);
    expect(list.has('new.example')).toBe(true);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('keeps the last good list while the file is gone, and says so once', () => {
    write('good.example');
    const list = new SpamDomainsFile(path);
    rmSync(path);
    list.refresh();
    list.refresh();
    expect(list.has('good.example')).toBe(true);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0][0]).toContain('ENOENT');
    expect(stderr.mock.calls[0][0]).not.toContain(dir);

    write('back.example');
    list.refresh();
    expect(list.has('back.example')).toBe(true);
    expect(list.has('good.example')).toBe(false);

    rmSync(path);
    list.refresh();
    expect(stderr).toHaveBeenCalledTimes(2);
  });

  it('refuses a file over the size limit as a whole and recovers', () => {
    write('good.example');
    const list = new SpamDomainsFile(path);

    write('big.example\n');
    truncateSync(path, SPAM_DOMAINS_FILE_LIMITS.maxBytes + 1);
    list.refresh();
    list.refresh();
    expect(list.has('big.example')).toBe(false);
    expect(list.has('good.example')).toBe(true);
    expect(stderr).toHaveBeenCalledTimes(1);

    write('small.example');
    list.refresh();
    expect(list.has('small.example')).toBe(true);
  });

  it('refuses a file with too many domains as a whole', () => {
    write('good.example');
    const list = new SpamDomainsFile(path);
    write(Array.from({ length: SPAM_DOMAINS_FILE_LIMITS.maxEntries + 1 }, (_, i) => `d${i}.example`).join('\n'));
    list.refresh();
    expect(list.has('d0.example')).toBe(false);
    expect(list.has('good.example')).toBe(true);
  });

  it.each([['an empty file', ''], ['an error page', '<html>\n<body>503 Service Unavailable</body>\n</html>\n']])(
    'does not replace the list with %s',
    (_name, text) => {
      write('good.example');
      const list = new SpamDomainsFile(path);
      write(text);
      list.refresh();
      expect(list.has('good.example')).toBe(true);
      expect(stderr).toHaveBeenCalledTimes(1);
    },
  );

  it('starts without a list when the path is missing or a directory', () => {
    expect(new SpamDomainsFile(path).has('good.example')).toBe(false);
    mkdirSync(path);
    expect(new SpamDomainsFile(path).has('good.example')).toBe(false);
    expect(stderr).toHaveBeenCalledTimes(2);
  });
});

describe('spam tools with IMAP_SPAM_DOMAINS_FILE', () => {
  const mails = ['a@listed.example', 'b@sub.listed.example', 'c@trusted.example', 'd@own.example', 'e@clean.example']
    .map((from, i) => ({ uid: i + 1, from, subject: `mail ${i + 1}` }));
  const imapService = { searchEmails: vi.fn(), fetchHeadersForUids: vi.fn(), bulkDelete: vi.fn() };

  async function call(tool: string, args: object): Promise<any> {
    const handlers = new Map<string, Function>();
    const server = { registerTool: (name: string, _config: unknown, handler: Function) => handlers.set(name, handler) };
    spamTools(server as any, imapService as any, new SpamService());
    return JSON.parse((await handlers.get(tool)!({ accountId: 'acc', folder: 'INBOX', limit: 100, ...args })).content[0].text);
  }

  beforeEach(() => {
    vi.stubEnv('IMAP_SPAM_DOMAINS', 'own.example');
    vi.stubEnv('IMAP_WHITELIST_DOMAINS', 'trusted.example');
    vi.stubEnv('IMAP_SPAM_DOMAINS_FILE', path);
    write('listed.example\ntrusted.example\nown.example\n');
    imapService.searchEmails.mockReset().mockResolvedValue(mails);
    imapService.fetchHeadersForUids.mockReset().mockResolvedValue(new Map());
    imapService.bulkDelete.mockReset().mockImplementation(async (_account, _folder, uids) => ({ deleted: uids.length, failed: 0, errors: [] }));
  });

  it('imap_check_spam reports a hit with its own reason, and the whitelist wins', async () => {
    const result = await call('imap_check_spam', { includeHeaderChecks: false });
    expect(result.spamEmails.map((m: any) => [m.domain, m.reason, m.confidence])).toEqual([
      ['listed.example', 'Domain is in the list file (IMAP_SPAM_DOMAINS_FILE)', 'medium'],
      ['own.example', 'Known spam/disposable email domain', 'high'],
    ]);
    expect(result.cleanCount).toBe(3);
  });

  it('imap_delete_spam never deletes because of the file, at any confidence', async () => {
    for (const minConfidence of ['high', 'medium', 'low']) {
      await call('imap_delete_spam', { minConfidence, dryRun: false });
    }
    expect(imapService.bulkDelete.mock.calls.map(c => c[2])).toEqual([[4], [4], [4]]);
  });

  it('imap_check_spam sees a new version of the file without a restart', async () => {
    const service = new SpamService();
    const check = () => service.checkEmails(mails, true).spam.map(s => s.domain);
    expect(check()).toEqual(['listed.example', 'own.example']);
    write('clean.example');
    expect(check()).toEqual(['own.example', 'clean.example']);
  });

  it('is off by default', async () => {
    vi.stubEnv('IMAP_SPAM_DOMAINS_FILE', '');
    const result = await call('imap_check_spam', { includeHeaderChecks: false });
    expect(result.spamEmails.map((m: any) => m.domain)).toEqual(['own.example']);
    expect(stderr).not.toHaveBeenCalled();
  });
});
