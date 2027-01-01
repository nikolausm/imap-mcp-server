import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DraftService } from '../src/services/draft-service.js';
import { draftIdentity } from '../src/services/draft-identity.js';
import { draftTools } from '../src/tools/draft-tools.js';
import type { ImapAccount } from '../src/types/index.js';

const account: ImapAccount = { id: 'a', name: 'A', host: 'imap.example.test', user: 'sender@example.test', password: 'synthetic', port: 993, tls: true };
const raw = Buffer.from([
  'From: sender@example.test', 'To: recipient@example.test', 'Bcc: hidden@example.test',
  'Message-ID: <draft@example.test>', 'Subject: Review me',
  'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="test"',
  '', '--test', 'Content-Type: text/plain', '', 'Original body',
  '--test', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="data.bin"',
  'Content-Transfer-Encoding: base64', '', 'AP9/', '--test--', '',
].join('\r\n'));

let client: any, service: DraftService, release: ReturnType<typeof vi.fn>;
beforeEach(() => {
  release = vi.fn();
  client = {
    mailbox: { uidValidity: 42n }, on: vi.fn(), connect: vi.fn(), logout: vi.fn(), close: vi.fn(),
    getMailboxLock: vi.fn(async () => ({ release })),
    search: vi.fn(async () => [7]), fetchOne: vi.fn(async () => ({ source: raw, flags: new Set(['\\Draft']) })),
    messageFlagsAdd: vi.fn(), messageFlagsRemove: vi.fn(), append: vi.fn(), messageDelete: vi.fn(),
  };
  service = new DraftService(() => client);
});
describe('read-only saved drafts', () => {
  it('selects read-only and returns exact identity, recipients, MIME and attachment metadata', async () => {
    const identity = await draftIdentity(account.id, 'Drafts', 7, '42', raw);
    expect((await service.list(account, 'Drafts')).drafts[0]).toMatchObject(identity);
    const result = await service.read(account, identity.draft);
    expect(result).toMatchObject(identity);
    expect(result.bcc?.value[0].address).toBe('hidden@example.test');
    expect(result.text).toContain('Original body');
    expect(result.attachments).toEqual([expect.objectContaining({ filename: 'data.bin', size: 3 })]);
    expect(Buffer.from(result.rawMimeBase64, 'base64')).toEqual(raw);
    expect(client.getMailboxLock).toHaveBeenCalledWith('Drafts', { readOnly: true });
    expect(client.fetchOne).toHaveBeenCalledWith(7, { source: true, flags: true }, { uid: true });
    for (const method of ['messageFlagsAdd', 'messageFlagsRemove', 'append', 'messageDelete']) expect(client[method]).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(2);
    expect(client.logout).toHaveBeenCalledTimes(2);
  });
  it('rejects mismatched identity and released locks on error', async () => {
    const { draft } = await draftIdentity(account.id, 'Drafts', 7, '42', raw);
    await expect(service.read(account, { ...draft, accountId: 'b' })).rejects.toThrow('accountId');
    await expect(service.read(account, { ...draft, uidValidity: '43' })).rejects.toThrow('UIDVALIDITY');
    await expect(service.read(account, { ...draft, messageId: '<wrong@example.test>' })).rejects.toThrow('Message-ID');
    client.fetchOne.mockResolvedValue({ source: raw, flags: new Set(['\\Draft', '\\Deleted']) });
    await expect(service.read(account, draft)).rejects.toThrow('no longer active');
    expect(release).toHaveBeenCalledTimes(3);
    expect(client.logout).toHaveBeenCalledTimes(3);
  });
  it('skips stale search results and limits newest drafts', async () => {
    client.search.mockResolvedValue([5, 6, 7]);
    client.fetchOne.mockImplementation(async (uid: number) => uid === 7 ? { source: raw, flags: new Set(['\\Deleted']) } : { source: raw, flags: new Set(['\\Draft']) });
    const result = await service.list(account, 'Drafts', 2);
    expect(result).toMatchObject({ total: 3, limit: 2, drafts: [{ draft: { uid: 6 } }] });
    expect(client.fetchOne.mock.calls.map((c: unknown[]) => c[0])).toEqual([7, 6]);
  });
  it('registers only the two read tools', () => {
    const server = { registerTool: vi.fn() };
    draftTools(server as any, {} as any, {} as any, service);
    expect(server.registerTool.mock.calls.map(c => c[0])).toEqual(['imap_list_drafts', 'imap_read_draft']);
  });
});
