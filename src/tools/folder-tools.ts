import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ImapService } from '../services/imap-service.js';
import { AccountManager } from '../services/account-manager.js';
import { isSystemFlag } from '../types/index.js';
import { errorReason } from '../utils/operation-error.js';
import { z } from 'zod';

// Backward-compatible account selector (accountId stays accepted; accountName
// and the single-account default are additive conveniences).
const accountSelector = {
  accountId: z.string().optional().describe('Account ID (from imap_list_accounts). Optional if accountName is given or only one account is configured.'),
  accountName: z.string().optional().describe('Account name instead of accountId. Optional if accountId is given or only one account is configured.'),
};

export function folderTools(
  server: McpServer,
  imapService: ImapService,
  accountManager: AccountManager
): void {
  // List folders tool
  server.registerTool('imap_list_folders', {
    description: 'List all folders/mailboxes for an account (names, hierarchy delimiter, attributes, RFC 6154 special-use role). Use this first to discover exact folder names before searching, moving, or creating subfolders — folder naming varies by provider (e.g. "Archive" vs "[Gmail]/All Mail" vs "INBOX.Archive"). The specialUse field ("\\\\Sent", "\\\\Drafts", "\\\\Trash", "\\\\Junk", "\\\\Archive") identifies a folder\'s role independent of its localized name (e.g. "Gesendet" is the Sent folder when specialUse is "\\\\Sent").',
    inputSchema: {
      ...accountSelector,
    }
  }, async ({ accountId: rawAccountId, accountName }) => {
    const accountId = accountManager.resolveAccountId(rawAccountId, accountName);
    const folders = await imapService.listFolders(accountId);
    
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          folders: folders.map(folder => ({
            name: folder.name,
            delimiter: folder.delimiter,
            attributes: folder.attributes,
            // RFC 6154 special-use role (language-independent): lets callers
            // find e.g. the Sent folder even when it is named "Gesendet".
            specialUse: folder.specialUse,
            hasChildren: !!folder.children && folder.children.length > 0,
          })),
        }, null, 2)
      }]
    };
  });

  // Get folder status tool
  server.registerTool('imap_folder_status', {
    description: 'Get status information about a folder',
    inputSchema: {
      ...accountSelector,
      folder: z.string().describe('Folder name'),
    }
  }, async ({ accountId: rawAccountId, accountName, folder }) => {
    const accountId = accountManager.resolveAccountId(rawAccountId, accountName);

    // Counts come from STATUS, not SELECT: imapflow's mailboxOpen() reports
    // `exists` but neither RECENT nor UNSEEN. STATUS runs first because RFC 3501
    // discourages issuing it against the currently selected mailbox.
    const status = await imapService.getFolderStatus(accountId, folder);
    const box = await imapService.selectFolder(accountId, folder);

    // imapflow returns flag sets as `Set`, which JSON.stringify renders as {}.
    const toFlagArray = (flags: Iterable<string> | undefined): string[] =>
      Array.from(flags ?? []);
    const flags = toFlagArray(box.flags);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          folder: folder,
          messages: {
            total: status.messages,
            new: status.recent,
            unseen: status.unseen,
          },
          uidvalidity: status.uidValidity,
          uidnext: status.uidNext,
          flags,
          permanentFlags: toFlagArray(box.permanentFlags),
          customKeywords: flags.filter(f => !isSystemFlag(f)),
        }, null, 2)
      }]
    };
  });

  // Create folder tool
  server.registerTool('imap_create_folder', {
    description:
      'Create a new IMAP folder/mailbox. Most servers also create any missing parent folders ' +
      '(e.g. creating "Archives/2026/2026-05" auto-creates "Archives" and "Archives/2026"). ' +
      'Returns success even if the folder already exists.',
    inputSchema: {
      ...accountSelector,
      folder: z.string().describe('Full folder path to create (e.g. "Archives/2026/2026-05" or "INBOX.Archive")'),
    }
  }, async ({ accountId: rawAccountId, accountName, folder }) => {
    const accountId = accountManager.resolveAccountId(rawAccountId, accountName);
    try {
      const result = await imapService.createFolder(accountId, folder);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: true,
            folder: result.path,
            created: result.created,
            alreadyExisted: result.alreadyExisted,
            message: result.alreadyExisted
              ? `Folder "${result.path}" already existed`
              : `Folder "${result.path}" created`,
          }, null, 2)
        }]
      };
    } catch (err) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            folder,
            error: err instanceof Error ? err.message : 'Unknown error',
          }, null, 2)
        }]
      };
    }
  });

  // Rename folder tool (#221)
  server.registerTool('imap_rename_folder', {
    description:
      'Rename (or re-path) an existing IMAP folder/mailbox in place with a single IMAP RENAME. ' +
      'Messages stay in the folder untouched (no move, copy or delete). Child folders are renamed with it, ' +
      'so their paths change too: renaming "Projects" to "Clients" turns "Projects/Acme" into "Clients/Acme" ' +
      '(see renamedChildren). Refuses when the source does not exist, when a folder with the new name already ' +
      'exists (it is never replaced or merged), and when either name is INBOX. ' +
      'System folders (Sent, Drafts, Trash, Junk, Archive, All Mail, Flagged/Starred, Important) and folders that ' +
      'contain one (e.g. "[Gmail]") are refused with reason "system_folder". If the server sets ' +
      'IMAP_MCP_MOVE_ALLOWED_FOLDERS, a rename that would change a listed name (the folder, its new name, or a child ' +
      'folder) is refused with reason "allowlisted_folder". ' +
      'The rename never expunges: if the folder is currently open it is first deselected by opening INBOX read-only, ' +
      'never with CLOSE, so messages flagged \\Deleted are not removed. ' +
      'On servers that expose labels as folders (Proton Mail Bridge "Labels/<name>"), renaming the folder renames the label. ' +
      'Use imap_list_folders first to get the exact current path and the hierarchy delimiter.',
    inputSchema: {
      ...accountSelector,
      folder: z.string().describe('Exact current full path of the folder to rename, as returned by imap_list_folders (e.g. "Labels/2024 KEF/AMS" or "INBOX.Projects")'),
      newName: z.string().describe('New full path, using the same hierarchy delimiter (e.g. "Labels/2024 KEF-AMS"). Must not already exist. Changing the parent part moves the folder in the hierarchy.'),
    }
  }, async ({ accountId: rawAccountId, accountName, folder, newName }) => {
    const accountId = accountManager.resolveAccountId(rawAccountId, accountName);
    try {
      const result = await imapService.renameFolder(accountId, folder, newName);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: true,
            oldPath: result.oldPath,
            newPath: result.newPath,
            renamedChildren: result.renamedChildren,
            message: `Folder "${result.oldPath}" renamed to "${result.newPath}"` +
              (result.renamedChildren.length > 0
                ? ` (${result.renamedChildren.length} child folder(s) renamed with it)`
                : ''),
          }, null, 2)
        }]
      };
    } catch (err) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            folder,
            newName,
            reason: errorReason(err),
            error: err instanceof Error ? err.message : 'Unknown error',
          }, null, 2)
        }]
      };
    }
  });

  // Get unread count tool
  server.registerTool('imap_get_unread_count', {
    description: 'Count unread (unseen) emails per folder, plus a total. Use for "how many unread do I have?" overviews. Defaults to all folders; pass a folders list to limit scope and speed it up. The result always includes complete (true/false) and failedFolders: folders that could not be checked are omitted from byFolder (never reported as 0), listed by name in failedFolders, and totalUnread is then only the subtotal of successfully checked folders — say so instead of stating it as the full total.',
    inputSchema: {
      ...accountSelector,
      folders: z.array(z.string()).optional().describe('List of folders to check (default: all)'),
    }
  }, async ({ accountId: rawAccountId, accountName, folders }) => {
    const accountId = accountManager.resolveAccountId(rawAccountId, accountName);
    const allFolders = await imapService.listFolders(accountId);
    const foldersToCheck = folders || allFolders.map(f => f.name);
    
    const unreadCounts: Record<string, number> = {};
    const failedFolders: string[] = [];
    let totalUnread = 0;

    for (const folderName of foldersToCheck) {
      try {
        const unreadMessages = await imapService.searchEmails(accountId, folderName, { seen: false });
        const count = unreadMessages.length;
        unreadCounts[folderName] = count;
        totalUnread += count;
      } catch {
        // A folder that can't be checked must not read as "0 unread": omit it
        // from byFolder and name it in failedFolders instead. The exception
        // text is deliberately not surfaced — it can carry server/user details.
        failedFolders.push(folderName);
      }
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          totalUnread,
          byFolder: unreadCounts,
          complete: failedFolders.length === 0,
          failedFolders,
        }, null, 2)
      }]
    };
  });
}