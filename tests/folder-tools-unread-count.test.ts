import { describe, it, expect, vi, beforeEach } from 'vitest';
import { folderTools } from '../src/tools/folder-tools.js';

/**
 * Covers imap_get_unread_count — issue #246: a folder that cannot be checked
 * must not be reported as 0 unread. Failed folders are omitted from byFolder,
 * named in failedFolders, and complete is false; totalUnread is then the
 * subtotal of successfully checked folders. Exception text never surfaces.
 */
let unreadHandler: Function;

const mockServer = {
  registerTool: vi.fn((name: string, _schema: any, handler: Function) => {
    if (name === 'imap_get_unread_count') {
      unreadHandler = handler;
    }
  }),
};

const mockImapService = {
  listFolders: vi.fn(),
  searchEmails: vi.fn(),
};

const msgs = (n: number) => Array.from({ length: n }, (_, i) => ({ uid: i + 1 }));

describe('imap_get_unread_count Tool Handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    folderTools(mockServer as any, mockImapService as any, { resolveAccountId: (id: string) => id } as any);
  });

  it('successful call stays complete with an empty failedFolders list', async () => {
    mockImapService.searchEmails
      .mockResolvedValueOnce(msgs(2))
      .mockResolvedValueOnce(msgs(3));

    const result = await unreadHandler({ accountId: 'acc1', folders: ['INBOX', 'Archive'] });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed).toEqual({
      totalUnread: 5,
      byFolder: { INBOX: 2, Archive: 3 },
      complete: true,
      failedFolders: [],
    });
  });

  it('a genuine zero stays 0 and complete', async () => {
    mockImapService.searchEmails.mockResolvedValueOnce([]);

    const result = await unreadHandler({ accountId: 'acc1', folders: ['INBOX'] });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.byFolder).toEqual({ INBOX: 0 });
    expect(parsed.totalUnread).toBe(0);
    expect(parsed.complete).toBe(true);
    expect(parsed.failedFolders).toEqual([]);
  });

  it('one failed folder is omitted, named, and the total is the checked subtotal', async () => {
    mockImapService.searchEmails
      .mockResolvedValueOnce(msgs(2))
      .mockRejectedValueOnce(new Error('NO [NOPERM] user secret@example.com denied'));

    const result = await unreadHandler({ accountId: 'acc1', folders: ['INBOX', 'Unavailable'] });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.totalUnread).toBe(2);
    expect(parsed.byFolder).toEqual({ INBOX: 2 });
    expect(parsed.byFolder).not.toHaveProperty('Unavailable');
    expect(parsed.complete).toBe(false);
    expect(parsed.failedFolders).toEqual(['Unavailable']);
    // No exception text, credentials, or server details in diagnostics.
    expect(result.content[0].text).not.toContain('NOPERM');
    expect(result.content[0].text).not.toContain('secret@example.com');
  });

  it('all folders failing reports an empty byFolder, not zeros', async () => {
    mockImapService.searchEmails
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockRejectedValueOnce(new Error('connection reset'));

    const result = await unreadHandler({ accountId: 'acc1', folders: ['INBOX', 'Archive'] });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.totalUnread).toBe(0);
    expect(parsed.byFolder).toEqual({});
    expect(parsed.complete).toBe(false);
    expect(parsed.failedFolders).toEqual(['INBOX', 'Archive']);
  });

  it('defaults to all folders from listFolders', async () => {
    mockImapService.listFolders.mockResolvedValueOnce([
      { name: 'INBOX' },
      { name: 'Sent' },
    ]);
    mockImapService.searchEmails
      .mockResolvedValueOnce(msgs(1))
      .mockResolvedValueOnce([]);

    const result = await unreadHandler({ accountId: 'acc1' });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.byFolder).toEqual({ INBOX: 1, Sent: 0 });
    expect(parsed.complete).toBe(true);
  });
});
