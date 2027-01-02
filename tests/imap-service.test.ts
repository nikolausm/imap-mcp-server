import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { simpleParser } from 'mailparser';
import { ImapService } from '../src/services/imap-service.js';
import { ImapAccount } from '../src/types/index.js';

// Create a mock class for ImapFlow
class MockImapFlow {
  public connectMock = vi.fn().mockResolvedValue(undefined);
  public logoutMock = vi.fn().mockResolvedValue(undefined);
  public listMock = vi.fn().mockResolvedValue([]);
  public mailboxOpenMock = vi.fn().mockResolvedValue({});
  public getMailboxLockMock = vi.fn().mockResolvedValue({ release: vi.fn() });
  public searchMock = vi.fn().mockResolvedValue([]);
  public fetchMock = vi.fn();
  public fetchOneMock = vi.fn().mockResolvedValue(null);
  public messageFlagsAddMock = vi.fn().mockResolvedValue(true);
  public messageFlagsRemoveMock = vi.fn().mockResolvedValue(true);
  public messageDeleteMock = vi.fn().mockResolvedValue(undefined);
  public messageMoveMock = vi.fn().mockResolvedValue({ path: 'INBOX', destination: 'Archive', uidMap: new Map([[123, 456]]) });
  public mailboxCreateMock = vi.fn().mockResolvedValue({ path: 'NewFolder', created: true });
  public mailboxRenameMock = vi.fn().mockImplementation((path: string, newPath: string) => Promise.resolve({ path, newPath }));
  public statusMock = vi.fn().mockResolvedValue({ messages: 10 });
  public usable = true;
  public onMock = vi.fn();

  connect() { return this.connectMock(); }
  logout() { return this.logoutMock(); }
  list() { return this.listMock(); }
  mailboxOpen(name: string) { return this.mailboxOpenMock(name); }
  getMailboxLock(name: string, opts?: any) { return opts === undefined ? this.getMailboxLockMock(name) : this.getMailboxLockMock(name, opts); }
  search(query: any, opts: any) { return this.searchMock(query, opts); }
  fetch(uids: any, query: any, options?: any) { return this.fetchMock(uids, query, options); }
  fetchOne(uid: any, opts: any, options: any) { return this.fetchOneMock(uid, opts, options); }
  messageFlagsAdd(uid: any, flags: any, opts: any) { return this.messageFlagsAddMock(uid, flags, opts); }
  messageFlagsRemove(uid: any, flags: any, opts: any) { return this.messageFlagsRemoveMock(uid, flags, opts); }
  messageDelete(uid: any, opts: any) { return this.messageDeleteMock(uid, opts); }
  messageMove(uid: any, target: any, opts: any) { return this.messageMoveMock(uid, target, opts); }
  mailboxCreate(path: any) { return this.mailboxCreateMock(path); }
  mailboxRename(path: any, newPath: any) { return this.mailboxRenameMock(path, newPath); }
  status(name: string, opts: any) { return this.statusMock(name, opts); }
  on(event: string, handler: any) { return this.onMock(event, handler); }
}

let mockInstance: MockImapFlow;

// Mock imapflow module
vi.mock('imapflow', () => {
  return {
    ImapFlow: class {
      constructor() {
        // Copy all properties from mockInstance
        Object.assign(this, mockInstance);
        // Bind methods
        this.connect = mockInstance.connect.bind(mockInstance);
        this.logout = mockInstance.logout.bind(mockInstance);
        this.list = mockInstance.list.bind(mockInstance);
        this.mailboxOpen = mockInstance.mailboxOpen.bind(mockInstance);
        this.getMailboxLock = mockInstance.getMailboxLock.bind(mockInstance);
        this.search = mockInstance.search.bind(mockInstance);
        this.fetch = mockInstance.fetch.bind(mockInstance);
        this.fetchOne = mockInstance.fetchOne.bind(mockInstance);
        this.messageFlagsAdd = mockInstance.messageFlagsAdd.bind(mockInstance);
        this.messageFlagsRemove = mockInstance.messageFlagsRemove.bind(mockInstance);
        this.messageDelete = mockInstance.messageDelete.bind(mockInstance);
        this.messageMove = mockInstance.messageMove.bind(mockInstance);
        this.mailboxCreate = mockInstance.mailboxCreate.bind(mockInstance);
        this.mailboxRename = mockInstance.mailboxRename.bind(mockInstance);
        this.status = mockInstance.status.bind(mockInstance);
        this.on = mockInstance.on.bind(mockInstance);
      }
    },
  };
});

// Helper to create a mock Headers Map
function createMockHeaders(entries: [string, any][]): Map<string, any> {
  return new Map(entries);
}

// Mock mailparser
vi.mock('mailparser', () => ({
  simpleParser: vi.fn().mockResolvedValue({
    date: new Date(),
    from: { text: 'sender@test.com' },
    to: [{ text: 'recipient@test.com' }],
    subject: 'Test Subject',
    messageId: '<test@message.id>',
    text: 'Plain text content',
    html: '<p>HTML content</p>',
    headers: new Map(),
    attachments: [],
  }),
}));

describe('ImapService', () => {
  let imapService: ImapService;
  let mockAccount: ImapAccount;

  beforeEach(() => {
    // Create fresh mock instance before each test
    mockInstance = new MockImapFlow();

    imapService = new ImapService();
    mockAccount = {
      id: 'test-account-id',
      name: 'Test Account',
      host: 'imap.test.com',
      port: 993,
      user: 'user@test.com',
      password: 'password123',
      tls: true,
    };
  });

  describe('connect', () => {
    it('should connect to IMAP server', async () => {
      await expect(imapService.connect(mockAccount)).resolves.toBeUndefined();
      expect(mockInstance.connectMock).toHaveBeenCalled();
    });

    it('should set up event handlers', async () => {
      await imapService.connect(mockAccount);
      expect(mockInstance.onMock).toHaveBeenCalledWith('error', expect.any(Function));
      expect(mockInstance.onMock).toHaveBeenCalledWith('close', expect.any(Function));
    });

    it('should not append IMAP enable hint for unrelated Gmail auth failures', async () => {
      mockAccount.host = 'imap.gmail.com';
      mockInstance.connectMock.mockRejectedValue(new Error('Authentication failed'));

      await expect(imapService.connect(mockAccount)).rejects.toThrow('Authentication failed');
      await expect(imapService.connect(mockAccount)).rejects.not.toThrow(/Enable IMAP|Forwarding and POP\/IMAP/);
    });
  });

  describe('disconnect', () => {
    it('should disconnect from IMAP server', async () => {
      await imapService.connect(mockAccount);
      await expect(imapService.disconnect(mockAccount.id)).resolves.toBeUndefined();
      expect(mockInstance.logoutMock).toHaveBeenCalled();
    });

    it('should handle disconnect when not connected', async () => {
      await expect(imapService.disconnect('non-existent')).resolves.toBeUndefined();
    });
  });

  describe('listFolders', () => {
    it('should list folders', async () => {
      mockInstance.listMock.mockResolvedValue([
        { path: 'INBOX', delimiter: '/', flags: ['\\HasNoChildren'] },
        { path: 'Sent', delimiter: '/', flags: ['\\Sent'] },
      ]);

      await imapService.connect(mockAccount);
      const folders = await imapService.listFolders(mockAccount.id);

      expect(folders).toHaveLength(2);
      expect(folders[0].name).toBe('INBOX');
      expect(folders[1].name).toBe('Sent');
    });
  });

  describe('testConnection', () => {
    it('should test connection successfully', async () => {
      mockInstance.listMock.mockResolvedValue([
        { path: 'INBOX' },
        { path: 'Sent' },
      ]);
      mockInstance.statusMock.mockResolvedValue({ messages: 42 });

      const result = await imapService.testConnection(mockAccount);

      expect(result.success).toBe(true);
      expect(result.folders).toContain('INBOX');
      expect(result.messageCount).toBe(42);
    });

    it('should return error on connection failure', async () => {
      mockInstance.connectMock.mockRejectedValue(new Error('Connection refused'));

      const result = await imapService.testConnection(mockAccount);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Connection refused');
    });

    it('should append provider-specific hint for explicit IMAP-disabled errors', async () => {
      mockAccount.host = 'imap.gmx.net';
      mockInstance.connectMock.mockRejectedValue(new Error('[ALERT] IMAP access disabled'));

      const result = await imapService.testConnection(mockAccount);

      expect(result.success).toBe(false);
      expect(result.error).toContain('[ALERT] IMAP access disabled');
      expect(result.error).toContain('Hint: GMX requires IMAP access to be manually enabled.');
      expect(result.error).toContain('Settings → Email → POP3 & IMAP → Enable IMAP access');
    });
  });

  describe('bulkDelete', () => {
    it('should move emails to Trash in chunks', async () => {
      await imapService.connect(mockAccount);

      const uids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const result = await imapService.bulkDelete(mockAccount.id, 'INBOX', uids, 5);

      expect(result.deleted).toBe(10);
      expect(result.failed).toBe(0);
      expect(mockInstance.messageMoveMock).toHaveBeenCalledTimes(2); // 2 chunks of 5
      expect(mockInstance.messageMoveMock).toHaveBeenCalledWith('1,2,3,4,5', 'Trash', { uid: true });
    });

    it('should permanently delete when already in Trash', async () => {
      await imapService.connect(mockAccount);

      const uids = [1, 2, 3];
      const result = await imapService.bulkDelete(mockAccount.id, 'Trash', uids, 5);

      expect(result.deleted).toBe(3);
      expect(mockInstance.messageDeleteMock).toHaveBeenCalledTimes(1);
    });

    it('should handle errors during bulk delete', async () => {
      mockInstance.messageMoveMock
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Move failed'));

      await imapService.connect(mockAccount);

      const uids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const result = await imapService.bulkDelete(mockAccount.id, 'INBOX', uids, 5);

      expect(result.deleted).toBe(5);
      expect(result.failed).toBe(5);
      expect(result.errors.length).toBe(1);
    });

    it('should call progress callback', async () => {
      await imapService.connect(mockAccount);

      const progressFn = vi.fn();
      const uids = [1, 2, 3, 4, 5, 6];
      await imapService.bulkDelete(mockAccount.id, 'INBOX', uids, 3, progressFn);

      expect(progressFn).toHaveBeenCalledTimes(2);
      expect(progressFn).toHaveBeenCalledWith(3, 6);
      expect(progressFn).toHaveBeenCalledWith(6, 6);
    });
  });

  describe('search criteria building', () => {
    it('should search with from criteria', async () => {
      mockInstance.fetchMock.mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve({ done: true }),
        }),
      });

      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', { from: 'test@example.com' });

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'test@example.com' }),
        expect.any(Object)
      );
    });

    it('should search all when no criteria', async () => {
      mockInstance.fetchMock.mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve({ done: true }),
        }),
      });

      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', {});

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({ all: true }),
        expect.any(Object)
      );
    });

    it('should fetch search results using UIDs', async () => {
      mockInstance.searchMock.mockResolvedValue([101, 105]);
      mockInstance.fetchMock.mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve({ done: true }),
        }),
      });

      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', {});

      expect(mockInstance.fetchMock).toHaveBeenCalledWith(
        [101, 105],
        expect.objectContaining({ uid: true, envelope: true, flags: true, internalDate: true }),
        { uid: true }
      );
    });

    it('should build a full bracketed HEADER message-id search clause (Apple needs brackets)', async () => {
      // default searchMock returns [] → searchEmails returns before fetch
      await imapService.connect(mockAccount);
      // input without brackets must be wrapped; case preserved
      await imapService.searchEmails(mockAccount.id, 'INBOX', { messageId: 'ABC@Host' });

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({ header: { 'message-id': '<ABC@Host>' } }),
        expect.any(Object)
      );
    });

    it('should search with a single custom keyword', async () => {
      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', { keywords: ['Important'] });

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({ keyword: 'Important' }),
        expect.any(Object)
      );
    });

    it('should OR multiple custom keywords', async () => {
      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', { keywords: ['Important', 'ToRead'] });

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          or: [{ keyword: 'Important' }, { keyword: 'ToRead' }],
        }),
        expect.any(Object)
      );
    });

    it('should exclude a single custom keyword via unKeyword', async () => {
      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', { unKeywords: ['Archived'] });

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({ unKeyword: 'Archived' }),
        expect.any(Object)
      );
    });

    it('should AND-exclude multiple custom keywords via NOT(OR(...))', async () => {
      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', { unKeywords: ['Archived', 'Spammy'] });

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          not: { or: [{ keyword: 'Archived' }, { keyword: 'Spammy' }] },
        }),
        expect.any(Object)
      );
    });

    it('should combine keywords with an existing criterion', async () => {
      await imapService.connect(mockAccount);
      await imapService.searchEmails(mockAccount.id, 'INBOX', { seen: false, keywords: ['Important'] });

      expect(mockInstance.searchMock).toHaveBeenCalledWith(
        expect.objectContaining({ seen: false, keyword: 'Important' }),
        expect.any(Object)
      );
    });

    it('should reject a system flag passed as a custom keyword', async () => {
      await imapService.connect(mockAccount);
      await expect(
        imapService.searchEmails(mockAccount.id, 'INBOX', { keywords: ['\\Seen'] })
      ).rejects.toThrow(/system flag/);
    });
  });

  describe('findEmailByMessageId', () => {
    it('finds a message in Archive and early-exits before later folders', async () => {
      mockInstance.listMock.mockResolvedValue([
        { path: 'INBOX', delimiter: '/', flags: [] },
        { path: 'Archive', delimiter: '/', flags: ['\\Archive'] },
        { path: 'Junk', delimiter: '/', flags: ['\\Junk'] },
      ]);

      let currentFolder = '';
      mockInstance.getMailboxLockMock.mockImplementation((name: string) => {
        currentFolder = name;
        return Promise.resolve({ release: vi.fn() });
      });
      mockInstance.searchMock.mockImplementation(() =>
        Promise.resolve(currentFolder === 'Archive' ? [42] : [])
      );
      mockInstance.fetchMock.mockImplementation(() => ({
        [Symbol.asyncIterator]: () => {
          let yielded = false;
          return {
            next: () => {
              if (currentFolder !== 'Archive' || yielded) return Promise.resolve({ done: true });
              yielded = true;
              return Promise.resolve({
                value: {
                  uid: 42,
                  internalDate: new Date('2026-01-01T00:00:00Z'),
                  envelope: {
                    subject: 'Archived mail',
                    messageId: '<found@host>',
                    from: [{ name: 'A', address: 'a@host' }],
                    to: [],
                  },
                  flags: new Set<string>(['\\Seen']),
                },
                done: false,
              });
            },
          };
        },
      }));

      await imapService.connect(mockAccount);
      const res = await imapService.findEmailByMessageId(mockAccount.id, '<found@host>');

      expect(res.found).toBe(true);
      expect(res.folder).toBe('Archive');
      expect(res.uid).toBe(42);
      expect(res.foldersSearched).toEqual(['INBOX', 'Archive']); // Junk never opened
    });

    it('rejects a substring false-positive Message-ID (exact verify)', async () => {
      mockInstance.listMock.mockResolvedValue([
        { path: 'INBOX', delimiter: '/', flags: [] },
      ]);
      mockInstance.searchMock.mockResolvedValue([7]);
      mockInstance.fetchMock.mockReturnValue({
        [Symbol.asyncIterator]: () => {
          let done = false;
          return {
            next: () => {
              if (done) return Promise.resolve({ done: true });
              done = true;
              return Promise.resolve({
                value: {
                  uid: 7,
                  internalDate: new Date(),
                  envelope: {
                    subject: 'Not it',
                    messageId: '<prefix-abc@host>', // contains 'abc@host' but != target
                    from: [{ address: 'x@host' }],
                    to: [],
                  },
                  flags: new Set<string>(),
                },
                done: false,
              });
            },
          };
        },
      });

      await imapService.connect(mockAccount);
      const res = await imapService.findEmailByMessageId(mockAccount.id, '<abc@host>');

      expect(res.found).toBe(false);
    });

    it('uses the Gmail \\All mailbox as the sole primary search target', async () => {
      // real ImapFlow returns `flags` as a Set, not an array (regression guard)
      mockInstance.listMock.mockResolvedValue([
        { path: 'INBOX', delimiter: '/', flags: new Set(['\\HasNoChildren']) },
        { path: '[Gmail]/All Mail', delimiter: '/', flags: new Set(['\\All']) },
        { path: '[Gmail]/Trash', delimiter: '/', flags: new Set(['\\Trash']) },
        { path: '[Gmail]/Sent Mail', delimiter: '/', flags: new Set(['\\Sent']) },
      ]);
      mockInstance.searchMock.mockResolvedValue([]); // no hit anywhere

      await imapService.connect(mockAccount);
      const res = await imapService.findEmailByMessageId(mockAccount.id, '<x@host>');

      expect(res.found).toBe(false);
      // \All fast path: only All Mail + Trash searched, NOT INBOX or Sent
      expect(res.foldersSearched).toEqual(['[Gmail]/All Mail', '[Gmail]/Trash']);
    });
  });

  describe('getLatestEmails', () => {
    it('should fetch only the latest UIDs and sort by date', async () => {
      const messageDates = [
        new Date('2025-01-08T10:00:00Z'),
        new Date('2025-01-09T09:00:00Z'),
      ];

      mockInstance.searchMock.mockResolvedValue([1, 2, 3, 4]);
      mockInstance.fetchMock.mockReturnValue({
        [Symbol.asyncIterator]: () => {
          let index = 0;
          return {
            next: () => {
              if (index >= messageDates.length) {
                return Promise.resolve({ done: true });
              }
              const msg = {
                uid: index === 0 ? 3 : 4,
                internalDate: messageDates[index],
                envelope: {
                  date: messageDates[index],
                  from: [{ name: 'Tester', address: 'tester@example.com' }],
                  to: [{ name: 'Recipient', address: 'recipient@example.com' }],
                  subject: `Test ${index}`,
                  messageId: `<test-${index}@example.com>`,
                },
                flags: new Set<string>(),
              };
              index += 1;
              return Promise.resolve({ value: msg, done: false });
            },
          };
        },
      });

      await imapService.connect(mockAccount);
      const result = await imapService.getLatestEmails(mockAccount.id, 'INBOX', 2);

      expect(mockInstance.fetchMock).toHaveBeenCalledWith(
        [3, 4],
        expect.objectContaining({ uid: true, envelope: true, flags: true, internalDate: true }),
        { uid: true }
      );
      expect(result).toHaveLength(2);
      expect(result[0].uid).toBe(4);
      expect(result[1].uid).toBe(3);
    });

    it('derives customKeywords from flags, excluding system flags', async () => {
      mockInstance.searchMock.mockResolvedValue([1]);
      mockInstance.fetchMock.mockReturnValue({
        [Symbol.asyncIterator]: () => {
          let done = false;
          return {
            next: () => {
              if (done) return Promise.resolve({ done: true });
              done = true;
              return Promise.resolve({
                value: {
                  uid: 1,
                  internalDate: new Date('2025-01-01'),
                  envelope: {
                    from: [{ address: 'a@host' }],
                    to: [],
                    subject: 'Mixed flags',
                    messageId: '<mixed@host>',
                  },
                  flags: new Set<string>(['\\Seen', '\\Flagged', '$cl_3']),
                },
                done: false,
              });
            },
          };
        },
      });

      await imapService.connect(mockAccount);
      const result = await imapService.getLatestEmails(mockAccount.id, 'INBOX', 1);

      expect(result[0].flags).toEqual(expect.arrayContaining(['\\Seen', '\\Flagged', '$cl_3']));
      expect(result[0].customKeywords).toEqual(['$cl_3']);
    });
  });

  describe('error handling', () => {
    it('should throw error when no connection exists', async () => {
      await expect(
        imapService.listFolders('non-existent-account')
      ).rejects.toThrow('No connection configured for account non-existent-account');
    });
  });

  describe('markAsRead', () => {
    it('should add Seen flag', async () => {
      await imapService.connect(mockAccount);
      await imapService.markAsRead(mockAccount.id, 'INBOX', 123);

      expect(mockInstance.messageFlagsAddMock).toHaveBeenCalledWith(
        123,
        ['\\Seen'],
        { uid: true }
      );
    });
  });

  describe('markAsUnread', () => {
    it('should remove Seen flag', async () => {
      await imapService.connect(mockAccount);
      await imapService.markAsUnread(mockAccount.id, 'INBOX', 123);

      expect(mockInstance.messageFlagsRemoveMock).toHaveBeenCalledWith(
        123,
        ['\\Seen'],
        { uid: true }
      );
    });
  });

  describe('flagEmail', () => {
    it('should add Flagged flag', async () => {
      await imapService.connect(mockAccount);
      await imapService.flagEmail(mockAccount.id, 'INBOX', 123);

      expect(mockInstance.messageFlagsAddMock).toHaveBeenCalledWith(
        123,
        ['\\Flagged'],
        { uid: true }
      );
    });
  });

  describe('unflagEmail', () => {
    it('should remove Flagged flag', async () => {
      await imapService.connect(mockAccount);
      await imapService.unflagEmail(mockAccount.id, 'INBOX', 123);

      expect(mockInstance.messageFlagsRemoveMock).toHaveBeenCalledWith(
        123,
        ['\\Flagged'],
        { uid: true }
      );
    });
  });

  describe('addKeyword', () => {
    it('should add the given keyword verbatim', async () => {
      await imapService.connect(mockAccount);
      await imapService.addKeyword(mockAccount.id, 'INBOX', 123, '$cl_3');

      expect(mockInstance.messageFlagsAddMock).toHaveBeenCalledWith(
        123,
        ['$cl_3'],
        { uid: true }
      );
    });

    it('should throw when the server rejects or ignores the keyword change', async () => {
      mockInstance.messageFlagsAddMock.mockResolvedValueOnce(false);
      await imapService.connect(mockAccount);

      await expect(
        imapService.addKeyword(mockAccount.id, 'INBOX', 123, '$cl_3')
      ).rejects.toThrow('Server did not apply keyword "$cl_3"');
    });

    it('should reject a system flag instead of applying it', async () => {
      await imapService.connect(mockAccount);

      await expect(
        imapService.addKeyword(mockAccount.id, 'INBOX', 123, '\\Deleted')
      ).rejects.toThrow('"\\Deleted" is a system flag, not a custom keyword');
      expect(mockInstance.messageFlagsAddMock).not.toHaveBeenCalled();
    });
  });

  describe('removeKeyword', () => {
    it('should remove the given keyword verbatim', async () => {
      await imapService.connect(mockAccount);
      await imapService.removeKeyword(mockAccount.id, 'INBOX', 123, '$cl_3');

      expect(mockInstance.messageFlagsRemoveMock).toHaveBeenCalledWith(
        123,
        ['$cl_3'],
        { uid: true }
      );
    });

    it('should throw when the server rejects or ignores the keyword change', async () => {
      mockInstance.messageFlagsRemoveMock.mockResolvedValueOnce(false);
      await imapService.connect(mockAccount);

      await expect(
        imapService.removeKeyword(mockAccount.id, 'INBOX', 123, '$cl_3')
      ).rejects.toThrow('Server did not remove keyword "$cl_3"');
    });

    it('should reject a system flag instead of removing it', async () => {
      await imapService.connect(mockAccount);

      await expect(
        imapService.removeKeyword(mockAccount.id, 'INBOX', 123, '\\Seen')
      ).rejects.toThrow('"\\Seen" is a system flag, not a custom keyword');
      expect(mockInstance.messageFlagsRemoveMock).not.toHaveBeenCalled();
    });
  });

  describe('deleteEmail', () => {
    it('should move email to Trash when not in Trash', async () => {
      await imapService.connect(mockAccount);
      await imapService.deleteEmail(mockAccount.id, 'INBOX', 123);

      expect(mockInstance.messageMoveMock).toHaveBeenCalledWith(
        123,
        'Trash',
        { uid: true }
      );
    });

    it('should permanently delete when already in Trash', async () => {
      await imapService.connect(mockAccount);
      await imapService.deleteEmail(mockAccount.id, 'Trash', 123);

      expect(mockInstance.messageDeleteMock).toHaveBeenCalledWith(
        123,
        { uid: true }
      );
    });
  });

  describe('moveEmail', () => {
    it('should move email to target folder and return result', async () => {
      await imapService.connect(mockAccount);
      const result = await imapService.moveEmail(mockAccount.id, 'INBOX', 123, 'Archive');

      expect(mockInstance.messageMoveMock).toHaveBeenCalledWith(
        123,
        'Archive',
        { uid: true }
      );
      expect(result).toEqual({
        path: 'INBOX',
        destination: 'Archive',
        uidMap: new Map([[123, 456]]),
      });
    });

    it('should throw when messageMove returns false', async () => {
      mockInstance.messageMoveMock.mockResolvedValueOnce(false);
      await imapService.connect(mockAccount);

      await expect(
        imapService.moveEmail(mockAccount.id, 'INBOX', 123, 'Archive')
      ).rejects.toThrow('Failed to move email UID 123 from INBOX to Archive');
    });

    it('should throw when messageMove returns undefined', async () => {
      mockInstance.messageMoveMock.mockResolvedValueOnce(undefined);
      await imapService.connect(mockAccount);

      await expect(
        imapService.moveEmail(mockAccount.id, 'INBOX', 123, 'Archive')
      ).rejects.toThrow('Failed to move email UID 123 from INBOX to Archive');
    });

    it('should release lock even when messageMove fails', async () => {
      const releaseMock = vi.fn();
      mockInstance.getMailboxLockMock.mockResolvedValueOnce({ release: releaseMock });
      mockInstance.messageMoveMock.mockResolvedValueOnce(false);
      await imapService.connect(mockAccount);

      await expect(
        imapService.moveEmail(mockAccount.id, 'INBOX', 123, 'Archive')
      ).rejects.toThrow();

      expect(releaseMock).toHaveBeenCalled();
    });

    it('should release lock when messageMove throws an exception', async () => {
      const releaseMock = vi.fn();
      mockInstance.getMailboxLockMock.mockResolvedValueOnce({ release: releaseMock });
      mockInstance.messageMoveMock.mockRejectedValueOnce(new Error('Connection lost'));
      await imapService.connect(mockAccount);

      await expect(
        imapService.moveEmail(mockAccount.id, 'INBOX', 123, 'Archive')
      ).rejects.toThrow('Connection lost');

      expect(releaseMock).toHaveBeenCalled();
    });

    it('should handle success without uidMap', async () => {
      mockInstance.messageMoveMock.mockResolvedValueOnce({
        path: 'INBOX',
        destination: 'Taxes',
      });
      await imapService.connect(mockAccount);
      const result = await imapService.moveEmail(mockAccount.id, 'INBOX', 123, 'Taxes');

      expect(result.path).toBe('INBOX');
      expect(result.destination).toBe('Taxes');
      expect(result.uidMap).toBeUndefined();
    });

    it('should auto-create destination when missing if requested', async () => {
      mockInstance.listMock.mockResolvedValue([{ path: 'INBOX', delimiter: '/', flags: [] }]);
      mockInstance.mailboxCreateMock.mockResolvedValueOnce({ path: 'Archive/2026', created: true });
      await imapService.connect(mockAccount);

      const result = await imapService.moveEmail(
        mockAccount.id, 'INBOX', 123, 'Archive/2026',
        { createDestinationIfMissing: true },
      );

      expect(mockInstance.mailboxCreateMock).toHaveBeenCalledWith('Archive/2026');
      expect(result.destinationCreated).toBe(true);
      expect(mockInstance.messageMoveMock).toHaveBeenCalled();
    });

    it('should not create destination when it already exists', async () => {
      mockInstance.listMock.mockResolvedValue([
        { path: 'INBOX', delimiter: '/', flags: [] },
        { path: 'Archive', delimiter: '/', flags: [] },
      ]);
      await imapService.connect(mockAccount);

      const result = await imapService.moveEmail(
        mockAccount.id, 'INBOX', 123, 'Archive',
        { createDestinationIfMissing: true },
      );

      expect(mockInstance.mailboxCreateMock).not.toHaveBeenCalled();
      expect(result.destinationCreated).toBeUndefined();
    });
  });

  describe('renameFolder', () => {
    const folders = [
      { path: 'INBOX', delimiter: '/' },
      { path: 'Projects', delimiter: '/' },
      { path: 'Projects/Acme', delimiter: '/' },
      { path: 'Projects/Acme/2026', delimiter: '/' },
      { path: 'ProjectsOld', delimiter: '/' },
      { path: 'Clients', delimiter: '/' },
    ];

    beforeEach(() => {
      mockInstance.listMock.mockResolvedValue(folders);
    });

    it('issues one RENAME and reports the children renamed with it', async () => {
      await imapService.connect(mockAccount);

      const result = await imapService.renameFolder(mockAccount.id, 'Projects', 'Work');

      expect(mockInstance.mailboxRenameMock).toHaveBeenCalledTimes(1);
      expect(mockInstance.mailboxRenameMock).toHaveBeenCalledWith('Projects', 'Work');
      expect(result).toEqual({
        oldPath: 'Projects',
        newPath: 'Work',
        renamedChildren: [
          { oldPath: 'Projects/Acme', newPath: 'Work/Acme' },
          { oldPath: 'Projects/Acme/2026', newPath: 'Work/Acme/2026' },
        ],
      });
      // Never emulated with moves, creates or deletes.
      expect(mockInstance.messageMoveMock).not.toHaveBeenCalled();
      expect(mockInstance.messageDeleteMock).not.toHaveBeenCalled();
      expect(mockInstance.mailboxCreateMock).not.toHaveBeenCalled();
    });

    it('refuses a missing source without sending RENAME', async () => {
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Nope', 'Work'))
        .rejects.toMatchObject({ reason: 'source_not_found' });
      expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
    });

    it('refuses an occupied destination without sending RENAME', async () => {
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Clients'))
        .rejects.toMatchObject({ reason: 'destination_exists' });
      expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
    });

    it.each([
      ['INBOX', 'Old Inbox'],
      ['inbox', 'Old Inbox'],
      ['Projects', 'INBOX'],
      ['Projects', 'Inbox'],
    ])('refuses INBOX (%s -> %s) without sending RENAME', async (from, to) => {
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, from, to))
        .rejects.toMatchObject({ reason: 'inbox_not_supported' });
      expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
    });

    describe('system folders', () => {
      const roles = ['\\Sent', '\\Drafts', '\\Trash', '\\Junk', '\\Archive', '\\All', '\\Flagged', '\\Important'];

      it.each(roles.flatMap(role => [
        [role, 'specialUse', { specialUse: role }],
        [role, 'LIST flags', { flags: new Set(['\\HasNoChildren', role]) }],
      ] as const))('refuses a folder with role %s from %s', async (_role, _from, entry) => {
        mockInstance.listMock.mockResolvedValue([{ path: 'Gesendet', delimiter: '/', ...entry }]);
        await imapService.connect(mockAccount);

        await expect(imapService.renameFolder(mockAccount.id, 'Gesendet', 'Work'))
          .rejects.toMatchObject({ reason: 'system_folder' });
        expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
      });

      it('refuses a parent of a system folder and names the child', async () => {
        mockInstance.listMock.mockResolvedValue([
          { path: '[Gmail]', delimiter: '/', flags: new Set(['\\Noselect', '\\HasChildren']) },
          { path: '[Gmail]/Sent Mail', delimiter: '/', flags: new Set(['\\Sent']), specialUse: '\\Sent' },
        ]);
        await imapService.connect(mockAccount);

        await expect(imapService.renameFolder(mockAccount.id, '[Gmail]', 'Google'))
          .rejects.toMatchObject({ reason: 'system_folder', message: expect.stringContaining('[Gmail]/Sent Mail') });
        expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
      });

      it('still renames an ordinary folder next to a system folder', async () => {
        mockInstance.listMock.mockResolvedValue([...folders, { path: 'Projects2', delimiter: '/', specialUse: '\\Sent' }]);
        await imapService.connect(mockAccount);

        await imapService.renameFolder(mockAccount.id, 'Projects', 'Work');
        expect(mockInstance.mailboxRenameMock).toHaveBeenCalledTimes(1);
      });
    });

    describe('with IMAP_MCP_MOVE_ALLOWED_FOLDERS', () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it.each([
        ['the source', 'Projects', 'Projects', 'Work'],
        ['the new name', 'Work', 'Projects', 'Work'],
      ])('refuses when %s is listed, before any IMAP call', async (_label, allowed, from, to) => {
        vi.stubEnv('IMAP_MCP_MOVE_ALLOWED_FOLDERS', `Other,${allowed}`);

        // Not connected: reaching IMAP would fail with a different error.
        await expect(imapService.renameFolder(mockAccount.id, from, to))
          .rejects.toMatchObject({ reason: 'allowlisted_folder' });
        expect(mockInstance.listMock).not.toHaveBeenCalled();
      });

      it.each([
        ['old', 'Projects/Acme/2026'],
        ['new', 'Work/Acme'],
      ])('refuses when the %s path of a child is listed', async (_label, allowed) => {
        vi.stubEnv('IMAP_MCP_MOVE_ALLOWED_FOLDERS', allowed);
        await imapService.connect(mockAccount);

        await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Work'))
          .rejects.toMatchObject({ reason: 'allowlisted_folder', message: expect.stringContaining(allowed) });
        expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
      });

      it('allows a rename that touches no listed name', async () => {
        vi.stubEnv('IMAP_MCP_MOVE_ALLOWED_FOLDERS', 'Trash,INBOX,projects');
        await imapService.connect(mockAccount);

        await imapService.renameFolder(mockAccount.id, 'Projects', 'Work');
        expect(mockInstance.mailboxRenameMock).toHaveBeenCalledTimes(1);
      });
    });

    describe('with a namespace prefix', () => {
      beforeEach(() => {
        (mockInstance as any).namespace = { prefix: 'INBOX.', delimiter: '.' };
        mockInstance.listMock.mockResolvedValue([
          { path: 'INBOX', delimiter: '.' },
          { path: 'INBOX.Projects', delimiter: '.' },
          { path: 'INBOX.Clients', delimiter: '.' },
        ]);
      });

      afterEach(() => {
        delete (mockInstance as any).namespace;
        vi.unstubAllEnvs();
      });

      it('checks the prefixed new name against the allowlist', async () => {
        vi.stubEnv('IMAP_MCP_MOVE_ALLOWED_FOLDERS', 'INBOX.Trash');
        await imapService.connect(mockAccount);

        await expect(imapService.renameFolder(mockAccount.id, 'INBOX.Projects', 'Trash'))
          .rejects.toMatchObject({ reason: 'allowlisted_folder' });
        expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
      });

      it('checks the prefixed new name against existing folders', async () => {
        await imapService.connect(mockAccount);

        await expect(imapService.renameFolder(mockAccount.id, 'INBOX.Projects', 'Clients'))
          .rejects.toMatchObject({ reason: 'destination_exists' });
      });

      it('sends and reports the prefixed paths', async () => {
        await imapService.connect(mockAccount);

        const result = await imapService.renameFolder(mockAccount.id, 'Projects', 'Work');
        expect(mockInstance.mailboxRenameMock).toHaveBeenCalledWith('INBOX.Projects', 'INBOX.Work');
        expect(result).toMatchObject({ oldPath: 'INBOX.Projects', newPath: 'INBOX.Work' });
      });
    });

    it('refuses renaming a folder to its own name', async () => {
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Projects'))
        .rejects.toMatchObject({ reason: 'same_name' });
      expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
    });

    it('reports a server NO as server_refused', async () => {
      mockInstance.mailboxRenameMock.mockRejectedValueOnce(
        Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'Permission denied' }),
      );
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Work'))
        .rejects.toMatchObject({ reason: 'server_refused', message: expect.stringContaining('Permission denied') });
    });

    it('reports a dropped connection as outcome_unknown and does not retry', async () => {
      mockInstance.mailboxRenameMock.mockRejectedValueOnce(new Error('Connection not available'));
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Work'))
        .rejects.toMatchObject({ reason: 'outcome_unknown' });
      expect(mockInstance.mailboxRenameMock).toHaveBeenCalledTimes(1);
    });

    it('holds a read-only INBOX lock around RENAME and releases it', async () => {
      const release = vi.fn();
      mockInstance.getMailboxLockMock.mockResolvedValueOnce({ release });
      await imapService.connect(mockAccount);

      await imapService.renameFolder(mockAccount.id, 'Projects', 'Work');

      expect(mockInstance.getMailboxLockMock).toHaveBeenCalledWith('INBOX', { readOnly: true });
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('releases the INBOX lock when RENAME fails', async () => {
      const release = vi.fn();
      mockInstance.getMailboxLockMock.mockResolvedValueOnce({ release });
      mockInstance.mailboxRenameMock.mockRejectedValueOnce(
        Object.assign(new Error('Command failed'), { responseStatus: 'NO' }),
      );
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Work'))
        .rejects.toMatchObject({ reason: 'server_refused' });
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('refuses with source_selected, sending nothing, if the source is still selected under the lock', async () => {
      (mockInstance as any).mailbox = { path: 'Projects' };
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Work'))
        .rejects.toMatchObject({ reason: 'source_selected' });
      expect(mockInstance.mailboxRenameMock).not.toHaveBeenCalled();
    });

    it('reports not_connected instead of success when imapflow returns undefined', async () => {
      mockInstance.mailboxRenameMock.mockResolvedValueOnce(undefined);
      await imapService.connect(mockAccount);

      await expect(imapService.renameFolder(mockAccount.id, 'Projects', 'Work'))
        .rejects.toMatchObject({ reason: 'not_connected' });
    });
  });

  describe('createFolder', () => {
    it('should create a new folder and return success', async () => {
      mockInstance.mailboxCreateMock.mockResolvedValueOnce({ path: 'Archive', created: true });
      await imapService.connect(mockAccount);

      const result = await imapService.createFolder(mockAccount.id, 'Archive');

      expect(mockInstance.mailboxCreateMock).toHaveBeenCalledWith('Archive');
      expect(result).toEqual({ path: 'Archive', created: true, alreadyExisted: false });
    });

    it('should mark already-existing folders as alreadyExisted', async () => {
      mockInstance.mailboxCreateMock.mockResolvedValueOnce({ path: 'INBOX', created: false });
      await imapService.connect(mockAccount);

      const result = await imapService.createFolder(mockAccount.id, 'INBOX');

      expect(result).toEqual({ path: 'INBOX', created: false, alreadyExisted: true });
    });

    it('should treat "already exists" errors as alreadyExisted, not failures', async () => {
      mockInstance.mailboxCreateMock.mockRejectedValueOnce(new Error('Mailbox already exists'));
      await imapService.connect(mockAccount);

      const result = await imapService.createFolder(mockAccount.id, 'INBOX');

      expect(result).toEqual({ path: 'INBOX', created: false, alreadyExisted: true });
    });

    it('should rethrow with context on real failures', async () => {
      mockInstance.mailboxCreateMock.mockRejectedValueOnce(new Error('Permission denied'));
      await imapService.connect(mockAccount);

      await expect(
        imapService.createFolder(mockAccount.id, 'Forbidden'),
      ).rejects.toThrow('Failed to create folder "Forbidden": Permission denied');
    });
  });

  describe('findThreadMessages', () => {
    it('should collect Message-IDs from source and search for replies in target', async () => {
      mockInstance.searchMock
        .mockResolvedValueOnce([10, 11])
        .mockResolvedValueOnce([100])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([101, 102])
        .mockResolvedValueOnce([102]);

      mockInstance.fetchMock.mockImplementation(async function* () {
        yield { uid: 10, envelope: { messageId: '<a@x>' } };
        yield { uid: 11, envelope: { messageId: '<b@x>' } };
      });

      await imapService.connect(mockAccount);
      const result = await imapService.findThreadMessages(
        mockAccount.id, 'Review', 'INBOX',
      );

      expect(result.messageIds).toEqual(['<a@x>', '<b@x>']);
      expect(result.uids).toEqual([100, 101, 102]);
    });

    it('should skip References search when disabled', async () => {
      mockInstance.searchMock
        .mockResolvedValueOnce([1])
        .mockResolvedValueOnce([200]);

      mockInstance.fetchMock.mockImplementation(async function* () {
        yield { uid: 1, envelope: { messageId: '<x@y>' } };
      });

      await imapService.connect(mockAccount);
      const result = await imapService.findThreadMessages(
        mockAccount.id, 'Review', 'INBOX', { searchReferences: false },
      );

      expect(mockInstance.searchMock).toHaveBeenCalledTimes(2);
      expect(result.uids).toEqual([200]);
    });

    it('should return empty result when source folder is empty', async () => {
      mockInstance.searchMock.mockResolvedValueOnce([]);

      await imapService.connect(mockAccount);
      const result = await imapService.findThreadMessages(
        mockAccount.id, 'EmptyFolder', 'INBOX',
      );

      expect(result.messageIds).toEqual([]);
      expect(result.uids).toEqual([]);
    });

    it('should tolerate per-message search errors', async () => {
      mockInstance.searchMock
        .mockResolvedValueOnce([1, 2])
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce([300])
        .mockResolvedValueOnce([301])
        .mockResolvedValueOnce([]);

      mockInstance.fetchMock.mockImplementation(async function* () {
        yield { uid: 1, envelope: { messageId: '<a@x>' } };
        yield { uid: 2, envelope: { messageId: '<b@x>' } };
      });

      await imapService.connect(mockAccount);
      const result = await imapService.findThreadMessages(
        mockAccount.id, 'Review', 'INBOX',
      );

      expect(result.uids).toEqual([300, 301]);
    });
  });

  describe('getEmailContent', () => {
    const mockedSimpleParser = vi.mocked(simpleParser);

    it('should return headers from parsed email', async () => {
      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email'),
        flags: new Set(['\\Seen']),
      });

      const headers = createMockHeaders([
        ['list-unsubscribe', '<https://example.com/unsub>, <mailto:unsub@example.com>'],
        ['list-unsubscribe-post', 'List-Unsubscribe=One-Click'],
        ['x-mailer', 'TestMailer 1.0'],
      ]);

      mockedSimpleParser.mockResolvedValue({
        date: new Date('2025-01-01'),
        from: { text: 'sender@test.com' },
        to: [{ text: 'recipient@test.com' }],
        subject: 'Newsletter',
        messageId: '<news@test.com>',
        text: 'Hello',
        html: '<p>Hello</p>',
        headers,
        attachments: [],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getEmailContent(mockAccount.id, 'INBOX', 42);

      expect(result.headers).toBeDefined();
      expect(result.headers['list-unsubscribe']).toBe('<https://example.com/unsub>, <mailto:unsub@example.com>');
      expect(result.headers['list-unsubscribe-post']).toBe('List-Unsubscribe=One-Click');
      expect(result.headers['x-mailer']).toBe('TestMailer 1.0');
    });

    it('should handle structured header values with text property', async () => {
      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email'),
        flags: new Set(),
      });

      const headers = createMockHeaders([
        ['from', { text: 'Sender <sender@test.com>' }],
        ['subject', 'Test'],
      ]);

      mockedSimpleParser.mockResolvedValue({
        date: new Date(),
        from: { text: 'sender@test.com' },
        to: [{ text: 'recipient@test.com' }],
        subject: 'Test',
        messageId: '<test@id>',
        text: 'body',
        headers,
        attachments: [],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getEmailContent(mockAccount.id, 'INBOX', 1);

      expect(result.headers['from']).toBe('Sender <sender@test.com>');
    });

    it('should return empty headers when parsed headers are absent', async () => {
      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email'),
        flags: new Set(),
      });

      mockedSimpleParser.mockResolvedValue({
        date: new Date(),
        from: { text: 'sender@test.com' },
        to: [{ text: 'recipient@test.com' }],
        subject: 'Test',
        messageId: '<test@id>',
        text: 'body',
        headers: undefined,
        attachments: [],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getEmailContent(mockAccount.id, 'INBOX', 1);

      expect(result.headers).toEqual({});
    });

    it('preserves envelope fields and returns Markdown by default (raw HTML omitted)', async () => {
      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email'),
        flags: new Set(['\\Seen']),
      });

      mockedSimpleParser.mockResolvedValue({
        date: new Date('2025-06-01'),
        from: { text: 'sender@test.com' },
        to: [{ text: 'recipient@test.com' }],
        subject: 'Backward compat',
        messageId: '<compat@test.com>',
        text: 'Plain text',
        html: '<b>HTML</b>',
        headers: new Map(),
        attachments: [],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getEmailContent(mockAccount.id, 'INBOX', 5);

      expect(result.from).toBe('sender@test.com');
      expect(result.subject).toBe('Backward compat');
      expect(result.uid).toBe(5);
      // Default bodyFormat is 'markdown': the short text/plain part is below threshold, so the
      // body is converted from HTML; raw htmlContent must NOT cross the boundary.
      expect(result.bodyFormat).toBe('markdown');
      expect(result.textContent).toBe('Plain text');
      expect(result.markdownContent).toBe('**HTML**');
      expect(result.htmlContent).toBeUndefined();
    });

    it('returns raw htmlContent only when bodyFormat is "html"', async () => {
      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email'),
        flags: new Set(['\\Seen']),
      });

      mockedSimpleParser.mockResolvedValue({
        date: new Date('2025-06-01'),
        from: { text: 'sender@test.com' },
        to: [{ text: 'recipient@test.com' }],
        subject: 'Legacy HTML',
        messageId: '<legacy@test.com>',
        text: 'Plain text',
        html: '<b>HTML</b>',
        headers: new Map(),
        attachments: [],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getEmailContent(mockAccount.id, 'INBOX', 6, { bodyFormat: 'html' });

      expect(result.bodyFormat).toBe('html');
      expect(result.textContent).toBe('Plain text');
      expect(result.htmlContent).toBe('<b>HTML</b>');
      expect(result.markdownContent).toBeUndefined();
    });
  });

  describe('getAttachmentContent', () => {
    const mockedSimpleParser = vi.mocked(simpleParser);

    beforeEach(() => {
      // Reset simpleParser to default mock for non-attachment tests
      mockedSimpleParser.mockResolvedValue({
        date: new Date(),
        from: { text: 'sender@test.com' },
        to: [{ text: 'recipient@test.com' }],
        subject: 'Test Subject',
        messageId: '<test@message.id>',
        text: 'Plain text content',
        html: '<p>HTML content</p>',
        headers: new Map(),
        attachments: [],
      } as any);
    });

    it('should download attachment by filename', async () => {
      const attachmentBuffer = Buffer.from('file content here');

      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email source'),
      });

      mockedSimpleParser.mockResolvedValue({
        attachments: [
          {
            filename: 'report.pdf',
            content: attachmentBuffer,
            contentType: 'application/pdf',
            contentId: undefined,
          },
        ],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getAttachmentContent(
        mockAccount.id,
        'INBOX',
        42,
        'report.pdf'
      );

      expect(result.content).toBe(attachmentBuffer);
      expect(result.contentType).toBe('application/pdf');
      expect(result.filename).toBe('report.pdf');
      expect(mockInstance.fetchOneMock).toHaveBeenCalledWith(42, { source: true }, { uid: true });
    });

    it('should download attachment by contentId', async () => {
      const attachmentBuffer = Buffer.from('inline image data');

      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email source'),
      });

      mockedSimpleParser.mockResolvedValue({
        attachments: [
          {
            filename: 'image.png',
            content: attachmentBuffer,
            contentType: 'image/png',
            contentId: 'cid-12345',
          },
        ],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getAttachmentContent(
        mockAccount.id,
        'INBOX',
        99,
        'cid-12345'
      );

      expect(result.content).toBe(attachmentBuffer);
      expect(result.contentType).toBe('image/png');
      expect(result.filename).toBe('image.png');
    });

    // #168: attachment names arrive in NFD from macOS senders but come back
    // from an LLM (or any text round-trip) in NFC. Both spellings render the
    // same and must resolve to the same attachment.
    it('should match an NFD-encoded filename when asked for the NFC spelling', async () => {
      const attachmentBuffer = Buffer.from('umlaut content');
      const nfdName = '\u00dcbersicht.pdf'.normalize('NFD');
      const nfcName = '\u00dcbersicht.pdf'.normalize('NFC');
      expect(nfdName).not.toBe(nfcName);

      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email source'),
      });
      mockedSimpleParser.mockResolvedValue({
        attachments: [
          { filename: nfdName, content: attachmentBuffer, contentType: 'application/pdf', contentId: undefined },
        ],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getAttachmentContent(mockAccount.id, 'INBOX', 42, nfcName);

      expect(result.content).toBe(attachmentBuffer);
      expect(result.filename).toBe(nfdName);
    });

    it('should match an NFC-encoded filename when asked for the NFD spelling', async () => {
      const attachmentBuffer = Buffer.from('umlaut content');
      const nfdName = '\u00dcbersicht.pdf'.normalize('NFD');
      const nfcName = '\u00dcbersicht.pdf'.normalize('NFC');

      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email source'),
      });
      mockedSimpleParser.mockResolvedValue({
        attachments: [
          { filename: nfcName, content: attachmentBuffer, contentType: 'application/pdf', contentId: undefined },
        ],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getAttachmentContent(mockAccount.id, 'INBOX', 42, nfdName);

      expect(result.content).toBe(attachmentBuffer);
    });

    it('should match a contentId given without the angle brackets mailparser reports', async () => {
      const attachmentBuffer = Buffer.from('inline image data');

      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email source'),
      });
      mockedSimpleParser.mockResolvedValue({
        attachments: [
          { filename: 'image.png', content: attachmentBuffer, contentType: 'image/png', contentId: '<abc123@mail>' },
        ],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getAttachmentContent(mockAccount.id, 'INBOX', 99, 'abc123@mail');

      expect(result.content).toBe(attachmentBuffer);
      expect(result.filename).toBe('image.png');
    });

    it('should prefer an exact match over a normalized one', async () => {
      const exact = Buffer.from('exact');
      const other = Buffer.from('other');
      const nfdName = '\u00dcbersicht.pdf'.normalize('NFD');
      const nfcName = '\u00dcbersicht.pdf'.normalize('NFC');

      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email source'),
      });
      mockedSimpleParser.mockResolvedValue({
        attachments: [
          { filename: nfdName, content: other, contentType: 'application/pdf', contentId: undefined },
          { filename: nfcName, content: exact, contentType: 'application/pdf', contentId: undefined },
        ],
      } as any);

      await imapService.connect(mockAccount);
      const result = await imapService.getAttachmentContent(mockAccount.id, 'INBOX', 42, nfcName);

      expect(result.content).toBe(exact);
    });

    it('should throw error when email not found', async () => {
      mockInstance.fetchOneMock.mockResolvedValue(null);

      await imapService.connect(mockAccount);

      await expect(
        imapService.getAttachmentContent(mockAccount.id, 'INBOX', 999, 'file.txt')
      ).rejects.toThrow('Email with UID 999 not found');
    });

    it('should throw error when source is empty', async () => {
      mockInstance.fetchOneMock.mockResolvedValue({ source: null });

      await imapService.connect(mockAccount);

      await expect(
        imapService.getAttachmentContent(mockAccount.id, 'INBOX', 888, 'file.txt')
      ).rejects.toThrow('Email with UID 888 not found');
    });

    it('should throw error when attachment not found in email', async () => {
      mockInstance.fetchOneMock.mockResolvedValue({
        source: Buffer.from('fake raw email source'),
      });

      mockedSimpleParser.mockResolvedValue({
        attachments: [
          {
            filename: 'other-file.doc',
            content: Buffer.from('other content'),
            contentType: 'application/msword',
            contentId: undefined,
          },
        ],
      } as any);

      await imapService.connect(mockAccount);

      await expect(
        imapService.getAttachmentContent(mockAccount.id, 'INBOX', 42, 'missing-file.pdf')
      ).rejects.toThrow('Attachment "missing-file.pdf" not found in email UID 42');
    });
  });
});
