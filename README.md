# IMAP MCP Server

[![MCPVault: claimed](https://mcpvault.io/badge/imap-mcp-server.svg)](https://mcpvault.io/servers/imap-mcp-server/health?utm_source=external_badge&utm_medium=referral&utm_campaign=mcp_health_report)

A powerful Model Context Protocol (MCP) server that provides seamless IMAP email integration with secure account management and connection pooling.

## Features

- 🔐 **Secure Account Management**: Encrypted credential storage with AES-256 encryption
- 🚀 **Connection Pooling**: Efficient IMAP connection management
- 📧 **Comprehensive Email Operations**: Search, read, move, mark, delete, and bulk delete emails
- ✉️ **Email Sending**: Send, reply, and forward emails via SMTP
- 📁 **Folder Management**: List folders, check status, get unread counts
- 🔄 **Multiple Account Support**: Manage multiple IMAP accounts simultaneously
- 🛡️ **Type-Safe**: Built with TypeScript for reliability
- 🌐 **Web-Based Setup Wizard**: Easy account configuration with provider presets
- 📱 **15+ Email Providers**: Pre-configured settings for Gmail, Outlook, Yahoo, and more
- 🔗 **Auto SMTP Configuration**: Automatic SMTP settings based on IMAP provider

## Installation

> **Requires Node.js 22.12 or newer.** Node 18 and 20 have both reached
> end-of-life, and several of this package's dependencies no longer support
> them. Check yours with `node --version`.

### Run via npx (No Installation Required)

Once published to npm, you can run the server directly without cloning or building anything — `npx` downloads the prebuilt package and runs it:

```bash
npx -y imap-mcp-server
```

This is the easiest way to use the server in an MCP client (see [Configuration](#configuration) for ready-to-paste `npx` configs).

### Quick Install (Recommended)

#### macOS/Linux:
```bash
curl -fsSL https://raw.githubusercontent.com/nikolausm/imap-mcp-server/main/install.sh | bash
```

#### Windows (PowerShell as Administrator):
```powershell
iwr -useb https://raw.githubusercontent.com/nikolausm/imap-mcp-server/main/install.ps1 | iex
```

### Manual Installation

1. Clone the repository:
```bash
git clone https://github.com/nikolausm/imap-mcp-server.git
cd imap-mcp-server
```

2. Install dependencies:
```bash
npm install
```

3. Build the project:
```bash
npm run build
```

## Account Setup

Accounts are stored encrypted in `~/.imap-mcp/accounts.json`. This file is **shared by all run modes** — whether you start the server via `npx`, a global install, or a local clone, they all read the same accounts. So you only need to set up your accounts once.

### Setting Up Accounts in npx Mode

If you run the server via `npx` (no clone), you have two ways to add accounts:

**Option A — Run the setup wizard directly via npx (no install needed):**

```bash
npx -p imap-mcp-server imap-setup
```

This launches the same web-based wizard described below and writes to `~/.imap-mcp/accounts.json`, which your `npx`-configured MCP server then picks up automatically.

**Option B — Add accounts straight from your AI client:**

Once the MCP server is configured, just ask your assistant to add an account — it uses the `imap_add_account` tool. For example:

> "Add my IMAP account: host imap.gmail.com, port 993, user me@gmail.com, password …"

No separate setup step required.

### Web-Based Setup Wizard (Recommended)

After installation, run the setup wizard:

```bash
npm run setup
```

Or if installed globally:

```bash
imap-setup
```

Or directly via npx without installing:

```bash
npx -p imap-mcp-server imap-setup
```

This will:
1. Start a local web server
2. Open your browser to the setup wizard
3. Guide you through adding email accounts with pre-configured settings

The wizard listens on `127.0.0.1` only, so nothing else on your network can
reach it.

#### Running the wizard on another machine (server, NAS, VM)

**Recommended: SSH tunnel.** The wizard stays on loopback, and the connection is
encrypted:

```bash
ssh -L 3000:localhost:3000 my-server      # then, on the server:
imap-setup --no-open
```

Open `http://localhost:3000` in your local browser.

**Alternative: bind to the network.** Pass `--host` (or set `IMAP_MCP_BIND`):

```bash
imap-setup --host 0.0.0.0 --no-open
```

The wizard then requires an access token and prints a URL containing it, e.g.
`http://my-server:3000/?token=…`. Open that URL; the token is exchanged for a
session cookie and removed from the address bar. Requests without the token are
refused, and so are cross-origin requests. Scripts can send
`Authorization: Bearer <token>` instead. To use a fixed token rather than a
random one per start, set `IMAP_MCP_WIZARD_TOKEN` (at least 16 characters); it is then not printed.

The connection is plain HTTP, so anyone who can read your network traffic can
see the token and the passwords you enter. Use this only on networks you trust,
and prefer the SSH tunnel otherwise.

| Variable | Default | Meaning |
|---|---|---|
| `IMAP_MCP_BIND` | `127.0.0.1` | Address the wizard binds to (`--host` takes precedence) |
| `IMAP_MCP_WIZARD_TOKEN` | random per start | Access token when bound beyond loopback |
| `PORT` | `3000` | Port for `npm run web` (`imap-setup` uses `--port`) |

### Overriding Credentials via Environment Variables

You can override the username and password of an already-configured account at
runtime with environment variables — useful when you inject secrets from a
password manager or CI system instead of storing them in `accounts.json`.

The variables are keyed by the account **name**, uppercased with every
non-alphanumeric character replaced by `_`. For an account named `Work Gmail`
(key `WORK_GMAIL`):

| Variable | Overrides |
| --- | --- |
| `IMAP_MCP_ACCOUNT_WORK_GMAIL_IMAP_USERNAME` | IMAP username (`user`) |
| `IMAP_MCP_ACCOUNT_WORK_GMAIL_IMAP_PASSWORD` | IMAP password |
| `IMAP_MCP_ACCOUNT_WORK_GMAIL_SMTP_USERNAME` | SMTP username (`smtp.user`) |
| `IMAP_MCP_ACCOUNT_WORK_GMAIL_SMTP_PASSWORD` | SMTP password |

Notes:
- Overrides apply **only to existing accounts**; if no account's normalized name
  matches, the variable is ignored.
- They are applied **in memory only** — nothing is written back to
  `accounts.json`, and the values are used as-is (not re-encrypted).
- Variables are **consumed at startup**: on server start they are captured into
  an AES-256-encrypted in-memory cache and removed from `process.env`, so the
  plaintext secret does not linger in the environment (where it could leak to
  child processes or diagnostics). Set them before launching the server.

The setup wizard integrates with this: each credential field (IMAP password,
IMAP username, SMTP username, SMTP password) has a **"Do not save to config; set
later using an environment variable"** checkbox. When ticked, the value you enter
is still used to test the connection, but it is not written to `accounts.json` —
the wizard shows the exact variable name to export, and the account picks the
credential up from that variable at runtime.
- SMTP variables take effect only when the account already has an SMTP config.
- Each variable takes effect independently; set only the ones you need.

**If the variable is missing**, the account still holds the empty placeholder the
wizard wrote. Rather than dialing out with a blank credential — which providers
answer with a generic authentication failure that looks exactly like a wrong
password — the server refuses the connection and names what to set:

```
Account "Work Gmail" has IMAP credentials marked as environment-managed, but
this variable was not set when the server started:
IMAP_MCP_ACCOUNT_WORK_GMAIL_IMAP_PASSWORD. Set it and restart the server, or
store the credentials on the account via imap_update_account.
```

Because the variables are read once at startup, setting one in an already-running
shell has no effect until the server is restarted.

### Supported Email Providers

The setup wizard includes pre-configured settings for:
- Gmail / Google Workspace
- Microsoft Outlook / Hotmail / Live
- Yahoo Mail
- Apple iCloud Mail
- GMX
- WEB.DE
- IONOS (1&1)
- ProtonMail (with Bridge)
- Fastmail
- Zoho Mail
- AOL Mail
- mailbox.org
- Posteo
- Custom IMAP servers

## Configuration

### Claude Code (CLI)

#### Option A — via npx (no clone/build needed)

```bash
claude mcp add imap -- npx -y imap-mcp-server
```

This always runs the latest published version and requires no local build.

#### Option B — from a local clone

If you use [Claude Code](https://docs.anthropic.com/en/docs/claude-code) in the terminal, add the MCP server with a single command:

**Step 1:** Make sure you have built the project first (see [Manual Installation](#manual-installation)).

**Step 2:** Run this command in your terminal:

```bash
claude mcp add imap -- node /absolute/path/to/imap-mcp-server/dist/index.js
```

> **Important:** Replace `/absolute/path/to/imap-mcp-server` with the actual path where you cloned the repository. For example:
> ```bash
> # macOS/Linux example:
> claude mcp add imap -- node /Users/yourname/imap-mcp-server/dist/index.js
>
> # Windows example:
> claude mcp add imap -- node C:\Users\yourname\imap-mcp-server\dist\index.js
> ```

**Step 3:** Verify it was added:

```bash
claude mcp list
```

You should see `imap` in the list of configured MCP servers. That's it — the IMAP tools are now available in your Claude Code sessions.

> **Tip:** If you want to remove the server later, run:
> ```bash
> claude mcp remove imap
> ```

### Claude Desktop (GUI App)

Add the IMAP MCP server to your Claude Desktop configuration file:

**macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

**Option A — via npx (recommended, no clone/build needed):**

```json
{
  "mcpServers": {
    "imap": {
      "command": "npx",
      "args": ["-y", "imap-mcp-server"],
      "env": {}
    }
  }
}
```

**Option B — from a local clone:**

```json
{
  "mcpServers": {
    "imap": {
      "command": "node",
      "args": ["/path/to/imap-mcp-server/dist/index.js"],
      "env": {}
    }
  }
}
```

### Restricting tool access (read-only mode / allowlist)

By default all tools are exposed. You can restrict which tools the agent sees
using two environment variables (set them under the `env` key of your MCP
config). This is useful when you want to give an assistant **read-only** access
to a mailbox, or expose only a hand-picked subset of tools.

| Variable | Effect |
| --- | --- |
| `IMAP_MCP_READ_ONLY` | When truthy (`1`, `true`, `yes`, `on`), only the safe, read-only tools are registered — searching, reading, listing folders, unread counts, spam analysis. No tool that sends mail, deletes/moves messages, changes flags, or edits accounts is exposed. |
| `IMAP_MCP_ENABLED_TOOLS` | Comma-separated allowlist of tool names — only these are registered. Names are case-insensitive and the `imap_` prefix is optional (`search_emails` ≡ `imap_search_emails`). When set, it takes precedence over `IMAP_MCP_READ_ONLY`. |

**Example — read-only access:**

```json
{
  "mcpServers": {
    "imap": {
      "command": "npx",
      "args": ["-y", "imap-mcp-server"],
      "env": { "IMAP_MCP_READ_ONLY": "true" }
    }
  }
}
```

**Example — explicit allowlist:**

```json
{
  "mcpServers": {
    "imap": {
      "command": "npx",
      "args": ["-y", "imap-mcp-server"],
      "env": { "IMAP_MCP_ENABLED_TOOLS": "imap_search_emails,imap_get_email,imap_get_latest_emails" }
    }
  }
}
```

The read-only subset is: `imap_list_accounts`, `imap_connect`, `imap_disconnect`,
`imap_test_account`, `imap_search_emails`, `imap_get_email`,
`imap_get_latest_emails`, `imap_download_attachment`, `imap_find_thread_messages`,
`imap_find_email_by_message_id`, `imap_list_folders`, `imap_folder_status`,
`imap_get_unread_count`, `imap_check_spam`, `imap_domain_stats`,
`imap_list_spam_domains`, `imap_get_dmarc_report`.

### Logging moves

`IMAP_MCP_MOVE_LOG` keeps an audit trail of `imap_move_email`, which is useful
when an assistant files or cleans up mail unattended. It is off unless set.

| Variable | Effect |
| --- | --- |
| `IMAP_MCP_MOVE_LOG` | Path to a CSV file. Every moved (or failed) message gets one row: time, account, source folder and UID, target folder and new UID, status, error, sender, subject, date, Message-ID, and the optional `reason` passed to the tool. Only envelope headers are written, never bodies or credentials. |

Details:

- The file and its folder are created on first use, with a UTF-8 BOM and a header row so it opens directly in a spreadsheet. Cells that a spreadsheet would read as a formula get a leading `'`.
- A new file is created with owner-only permissions (`0600`). On Windows the file inherits its folder's permissions, so put it in a private folder. An existing file is left as it is.
- The header is created atomically, so several server processes starting at once write it exactly once. Rows from concurrent calls are not interleaved.
- If a row can't be written, the move still happens, and the response reports `logged: false` with a `logWarning`.
- To undo a move, look up the Message-ID with `imap_find_email_by_message_id`, since UIDs change when a message moves.

```json
"env": { "IMAP_MCP_MOVE_LOG": "/home/me/mail-moves.csv" }
### Restricting move destinations

`IMAP_MCP_MOVE_ALLOWED_FOLDERS` limits where `imap_move_email` may move mail,
which is useful when an assistant runs unattended (for example a daily inbox
cleanup that should only ever move to Trash). It is off unless set.

| Variable | Effect |
| --- | --- |
| `IMAP_MCP_MOVE_ALLOWED_FOLDERS` | Comma-separated list of allowed destination folders, e.g. `Trash,INBOX`. A move to any other folder is refused before the IMAP server is contacted, so `createDestinationIfMissing` cannot create a folder outside the list. Names must match exactly as `imap_list_folders` reports them (case and spaces count, because servers may treat `Archive` and `archive` as different folders). The only exception is `INBOX`, which is case-insensitive per RFC 3501. Spaces around the commas are ignored. |

```json
"env": { "IMAP_MCP_MOVE_ALLOWED_FOLDERS": "Trash,INBOX" }
```

## Usage

Once configured, the IMAP MCP server provides the following tools in Claude:

> **Choosing an account.** For the email and folder tools, `accountId` is
> **optional** and backward-compatible. You may instead pass `accountName`, and
> if you only have a **single** account configured you can omit both — that
> account is used by default. With multiple accounts and no selector, the tool
> returns a clear error listing your options (`imap_list_accounts`).

### Account Management

- **imap_add_account**: Add a new IMAP account
  ```
  Parameters:
  - name: Friendly name for the account
  - host: IMAP server hostname
  - port: Server port (default: 993)
  - user: Username
  - password: Password
  - tls: Use TLS/SSL (default: true)
  - allowStartTLS: When tls is false, set to false to also disable the
      opportunistic STARTTLS upgrade imapflow otherwise attempts whenever the
      server advertises it (validating the cert against `host` regardless of
      `tls`). Needed for providers that advertise STARTTLS on a hostname
      covered only by a shared/wildcard cert. Defaults to true.
  - sentFolder: Explicit Sent-folder name for sent-mail copies, e.g. "Gesendet"
      (optional — only needed when the server has no \Sent SPECIAL-USE folder
      and auto-detection fails)
  - defaultBcc: Optional BCC address(es) applied automatically to every
      outbound send, reply, forward, and draft for this account. Merged with
      any per-call `bcc` (duplicates removed case-insensitively)
  - allowedFrom: Optional list of additional sender identities permitted in
      outbound `From` headers. The account email and login are always allowed
  ```

- **imap_update_account**: Update an existing account (fix SMTP settings, rename, etc.)
  ```
  Parameters:
  - accountId: ID of the account to update
  - name, host, port, user, password, tls, allowStartTLS, email: IMAP fields (all optional)
  - smtpHost, smtpPort, smtpSecure, smtpUser, smtpPassword: SMTP fields (optional)
  - saveToSent: Save sent emails to the Sent folder (optional)
  - sentFolder: Explicit Sent-folder override (optional). Pass an empty string
      to clear the override and re-enable auto-detection
  - defaultBcc: Optional default BCC address(es) (optional). Pass an empty
      string to clear
  - allowedFrom: Optional list of additional sender identities. Pass an empty
      array to clear
  ```

`allowedFrom` is an application-level guardrail, not a hard security boundary:
an agent with access to `imap_update_account` can change the allowed identities.
The SMTP server must enforce the actual sender authorization policy. Sender
mailbox addresses are matched case-insensitively; the supplied display name and
address casing are preserved in the outbound `From` header. This applies to
sending, drafts, replies, and forwards.

- **imap_list_accounts**: List all configured accounts

- **imap_remove_account**: Remove an account
  ```
  Parameters:
  - accountId: ID of the account to remove
  ```

- **imap_connect**: Connect to an account
  ```
  Parameters:
  - accountId OR accountName: Account identifier
  ```

- **imap_disconnect**: Disconnect from an account
  ```
  Parameters:
  - accountId: Account to disconnect
  ```

### Email Operations

- **imap_search_emails**: Search for emails
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name (default: INBOX; ignored when searchAllFolders is true)
  - searchAllFolders: Search across ALL folders at once (default: false).
      Skips Trash/Spam/Drafts and non-selectable folders by default. Use when a
      message may have been filed/moved/archived and you don't know its folder.
  - includeTrash, includeSpam, includeDrafts: Opt those noisy folders back into
      a searchAllFolders run (default: false each)
  - from, to, subject, body: Search criteria
  - since, before: Date filters
  - seen, flagged: Status filters
  - keywords: Match messages with ANY of these custom keywords (server-side OR).
      Read a mailbox's available custom keywords from `imap_folder_status`'s
      `customKeywords` field first.
  - unKeywords: Exclude messages with ANY of these custom keywords (result has
      NONE of them). Same keyword source as `keywords`.
  - limit: Max results (default: 50)
  - includeBody: Include parsed message body in the response (default: false).
      Fetches the RFC822 source once and parses it with mailparser, so you get
      uid + body in a single tool call instead of paying the N+1 cost of one
      `imap_get_email` per match. Body is rendered per `bodyFormat` and capped
      at `bodyMaxLength` per field.
  - bodyFormat: How to render the body when `includeBody` is true — `markdown`
      (default, clean Markdown via Turndown), `text`, `html`, or `auto`.
  - bodyMaxLength: Per-field cap when `includeBody` is true (default: 10000).
  ```
  > With `searchAllFolders`, results include a `folder` field per message plus
  > `foldersSearched`, and any folder that failed to open is reported in
  > `foldersErrored` (so a 0-result answer is never silently incomplete).
  >
  > `includeBody` is honored in the single-folder path only. For a
  > cross-folder sweep the lightweight header shape is preserved by design —
  > pulling RFC822 source for every match across many folders would multiply
  > bandwidth and parse cost. Follow up with `imap_get_email` for the specific
  > uids whose bodies you need.
  >
  > On some servers a "flagged"/starred message carries a custom keyword (e.g.
  > an Open-Xchange color label or Apple's `$MailFlagBit*`) instead of, or in
  > addition to, the `\Flagged` system flag — after any flagged search, check
  > each result's `customKeywords` field before concluding a message is or
  > isn't flagged.

- **imap_get_email**: Get full email content
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name
  - uid: Email UID
  - maxContentLength: Max characters for text/html body (default: 10000)
  - includeAttachmentText: Include text attachment previews (default: true)
  - maxAttachmentTextChars: Max characters per text attachment (default: 100000)
  ```

- **imap_get_latest_emails**: Get recent emails
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name (default: INBOX)
  - count: Number of emails (default: 10)
  - includeBody: Include parsed message body (default: false). Same semantics
      as the `includeBody` option on `imap_search_emails` — one round-trip
      instead of N×`imap_get_email`.
  - bodyFormat: `markdown` (default), `text`, `html`, or `auto`.
  - bodyMaxLength: Per-field cap (default: 10000).
  ```

- **imap_mark_as_read/unread**: Change email read status
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name
  - uid: Email UID, OR an array of UIDs to flag in one call. Batch uses a
      single IMAP STORE so the operation is atomic at the server level — all
      UIDs are flagged, or none. Useful when triaging many messages at once.
  ```

- **imap_flag_email/unflag_email**: Star/unstar an email (sets or clears the IMAP \Flagged system flag — shows as a "star" in Gmail and Apple Mail). Some servers/clients (Open-Xchange, Apple Mail) also set a separate custom keyword (e.g. `$cl_N`, `$MailFlagBit*`) when flagging; unflag only clears `\Flagged`, so if a message still shows as flagged, check `customKeywords` via `imap_get_email` and clear it with `imap_remove_keyword`.
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name
  - uid: Email UID
  ```

- **imap_add_keyword/remove_keyword**: Set or clear an arbitrary *custom* (non-system) IMAP keyword/label on an email, passed through verbatim (e.g. provider color labels like Open-Xchange's `$cl_1`..`$cl_10` or Apple Mail's `$MailFlagBit0`..`$MailFlagBit2`, or any other custom keyword). Backslash-prefixed system flags (e.g. `\Flagged`, `\Seen`, `\Deleted`) are rejected — use the dedicated flag/read tools for those. Not every server permits custom-keyword changes (see the mailbox's PERMANENTFLAGS); if the server rejects or silently ignores the change, the call fails instead of reporting success.
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name
  - uid: Email UID
  - keyword: IMAP keyword to set/remove (e.g. "$cl_3")
  ```

- **imap_delete_email**: Delete an email
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name
  - uid: Email UID
  ```

- **imap_move_email**: Move an email from one folder to another
  ```
  Parameters:
  - accountId: Account ID
  - folder: Source folder name (default: INBOX)
  - uid: Email UID, OR an array of UIDs to move in one call. Batch moves are
      attributed per-uid in the response (`results[]` with per-uid `uidMap`
      and any errors). Single-uid calls return the legacy response shape.
  - targetFolder: Destination folder name
  - createDestinationIfMissing: Create the destination folder if it does not exist (default: false)
  - reason: Optional note recorded in the move log (e.g. "rule 4: cold outreach")
  ```
  When `IMAP_MCP_MOVE_LOG` is set (see [Logging moves](#logging-moves)), the
  response also includes `logged`, plus `logWarning` if the row could not be written.
  Honors `IMAP_MCP_MOVE_ALLOWED_FOLDERS` (see
  [Restricting move destinations](#restricting-move-destinations)): a refused
  target returns `success: false` and `movedCount: 0` without contacting the server.

- **imap_get_dmarc_report**: Decode DMARC aggregate report emails (.zip, .xml.gz or .xml attachment) into a pass/fail summary. Read-only.
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name (default: INBOX)
  - uid: Email UID or array of up to 50 UIDs
  - detail: "issues" (default, only records with a DKIM/SPF/DMARC failure) or "full"
  ```
  Returns `allPass`, overall `totals`, an `issues` list that groups failing
  source IPs across all reports, and per-report metadata (reporting org, date
  range, published policy). The tool makes no network requests other than
  IMAP.

  Limits, enforced before downloading (email size) and before decoding or
  parsing (everything else):

  | Limit | Value |
  | --- | --- |
  | Size of one email, checked against the server-reported size before it is downloaded or MIME-parsed | 8 MB |
  | Attachments in one email | 10 |
  | Email bytes downloaded per call, all UIDs together | 40 MB |
  | Attachment size (compressed or not) | 5 MB |
  | Decoded size of one report (raw XML, gzip output, stored or deflated ZIP entry) | 20 MB |
  | Files read from one ZIP | 16 |
  | Decoded bytes per call, all attachments together | 40 MB |
  | Emails per call | 50 |
  | Records and issues returned | 500 each (`recordsTruncated` / `issuesTruncated` when cut) |

  An attachment over a limit is reported in `errors` for that email, and the
  other emails are still processed.

- **imap_find_thread_messages**: Find inbox messages that belong to the same conversation threads as messages already sorted into another folder. Uses RFC 3501 HEADER search on In-Reply-To and References — works on any IMAP server.
  ```
  Parameters:
  - accountId: Account ID
  - sourceFolder: Folder containing the already-sorted thread messages
  - searchFolder: Folder to search for related messages (default: INBOX)
  - searchReferences: Also match the References header for multi-level threads (default: true)
  - includeBody: Include parsed message body for each found thread message
      (default: false). Same semantics as the `includeBody` option on
      `imap_search_emails` — one round-trip instead of N×`imap_get_email`.
  - bodyFormat: `markdown` (default), `text`, `html`, or `auto`.
  - bodyMaxLength: Per-field cap (default: 10000).
  ```

- **imap_download_attachment**: Download an email attachment (returns images inline, extracts text from PDFs, or saves to downloads directory)
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name (default: INBOX)
  - uid: Email UID
  - filename: Attachment filename or contentId (as listed by imap_get_email; NFC/NFD
      spellings of accented characters are treated as equal, and a contentId may
      be passed with or without angle brackets)
  - savePath: Optional file path to save the attachment to
  - extractText: For PDFs, extract and return text content inline (default: true)
  ```

- **imap_bulk_delete**: Delete multiple emails at once with chunking and auto-reconnection
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name (default: INBOX)
  - uids: Array of email UIDs to delete
  - chunkSize: Emails to delete per batch (default: 50)
  ```

- **imap_bulk_delete_by_search**: Search for emails matching criteria and delete them all
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name (default: INBOX)
  - from, to, subject: Search criteria (optional)
  - before, since: Date filters (optional)
  - chunkSize: Emails to delete per batch (default: 50)
  - dryRun: Preview what would be deleted without deleting (default: false)
  ```
  At least one concrete criterion (`from`, `to`, `subject`, `before`, or `since`)
  is required — a call with no criteria is refused, so it can never match and
  delete an entire folder. On servers whose SEARCH is broken (see
  Troubleshooting → Search returns nothing) this tool, `imap_delete_spam` and
  `imap_delete_by_domain` return an error instead of deleting from a
  client-side match.

- **imap_send_email**: Send a new email
  ```
  Parameters:
  - accountId: Account ID to send from
  - from: Sender identity (optional). Must match the account email/login or an
      address configured in `allowedFrom`
  - to: Recipient email address(es) — an array, or a single comma-separated string
  - subject: Email subject
  - text: Plain text content (optional)
  - html: HTML content (optional)
  - cc: CC recipients (optional)
  - bcc: BCC recipients (optional)
  - replyTo: Reply-to address (optional)
  - attachments: Array of attachments (optional)
    - filename: Attachment filename
    - content: Base64 encoded content; provide exactly one of `content` or `path`
    - path: Readable local file path to attach; provide exactly one of `path` or `content`
    - contentType: MIME type (optional; detected from the filename extension when omitted)
    - contentDisposition: "attachment" (default) or "inline" — use "inline" for images shown in the HTML body via cid:
    - cid: Content-ID for inline attachments; must match the `cid:` value used in an `<img src="cid:...">` tag in `html`
  - dryRun: Validate attachments and compose MIME without sending or saving to Sent (optional, default: false)
  ```
  Attachments are validated before SMTP is contacted. Invalid base64, unreadable
  paths, missing filenames, ambiguous sources, and inline attachments without
  `cid` fail fast. Successful sends and dry-runs return `attachmentCount` and
  safe `attachmentDiagnostics`: filename, MIME type, size, source, disposition,
  and cid. Diagnostics omit bytes, raw MIME, and local file paths.

  For large files, upload with `imap_upload_file` first and pass its returned
  local `path`; for inline images, set `contentDisposition: "inline"` and a
  matching `cid`.

  After sending, a copy is saved to the account's Sent folder (unless
  `saveToSent` is disabled on the account). The folder is resolved via the
  account's `sentFolder` override → the server's `\Sent` SPECIAL-USE flag →
  a list of known localized names ("Sent", "Gesendet", "Éléments envoyés", …).
  The response reports the outcome: `savedToSent` (boolean), `sentFolder`
  (the folder used), and — when the save fails — `sentSaveError` explaining
  why, instead of failing silently. The same applies to `imap_reply_to_email`
  and `imap_forward_email`.

  When the account has `defaultBcc` configured, those address(es) are always
  BCC'd on send, reply, forward, and draft (merged with any per-call `bcc`;
  duplicates removed case-insensitively). The Bcc header is kept in the MIME
  stored for drafts and Sent-folder copies so mail clients show it.

- **imap_list_drafts**: Read-only listing of active saved drafts (including drafts created by other mail clients). Select an account, optionally override the Drafts mailbox, and request up to 100 newest drafts. Returns stable draft references and SHA-256 content hashes.
- **imap_read_draft**: Review a saved draft by its complete returned reference (account, mailbox, UID, UIDVALIDITY, Message-ID). Returns recipients, bodies, attachment metadata, exact MIME in base64 and the content hash. Refuses changed mailbox generations, Message-IDs or inactive drafts. Both tools select the mailbox read-only and do not set Seen, edit, send or write a local journal.
- **imap_save_draft**: Save an email as a draft (no send). Takes the same fields as `imap_send_email`, plus `inReplyTo`, `references`, and an optional `folder` override for the Drafts folder.
- **imap_save_reply_draft**: Save a reply to an existing email (`folder` + `uid`) as a draft (no send), quoted the way Outlook's Reply / Reply All does: your `html`/`text` on top (if you pass only `html`, the plain-text part is generated from it), a From / Sent / To / Cc / Subject block, then the original's own formatted HTML (its `<head>` styles kept) with its inline images re-attached under the same Content-IDs. The server reads the original, so long threads never pass through the caller. It replies to the original sender; `replyAll` (default `false`, like `imap_reply_to_email`) adds the other recipients and removes the account's own addresses. The `Re:` subject (an existing `Re:`/`AW:` prefix is kept) and `In-Reply-To`/`References` are set automatically. Optional `cc`, `bcc`, `attachments`, `quoteOriginal` (default `true`), `timeZone` for the Sent line (an IANA name; an unknown zone is rejected with a clear error), and `draftsFolder`. It writes to the mailbox, so it is not part of the read-only tool set; enable it explicitly with `IMAP_MCP_ENABLED_TOOLS`.

- **imap_reply_to_email**: Reply to an existing email. The subject gets a `Re:` prefix unless it already starts with `Re:` or the German `AW:`, matched case-insensitively with optional whitespace before the colon (`RE: Budget` and `re:Budget` are kept as they are).
  Recipients (`to`/`cc`) are parsed with Nodemailer's address parser, the same one
  that builds the SMTP envelope. RFC 5322 groups (`Team: a@x.org, b@x.org;`) are
  expanded to their members, so an own address inside a group is filtered too. An
  entry without a valid address is rejected with an error.
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder containing the original email
  - uid: UID of the email to reply to
  - text: Plain text reply content (optional)
  - html: HTML reply content (optional)
  - replyAll: Reply to all recipients (default: false)
  - cc: Additional CC recipients (optional; array or comma-separated string).
      Merged with the replyAll Cc; addresses already on the reply, the account's
      own addresses and duplicates are dropped. Threading headers are kept
  - bcc: BCC recipients (optional; merged with account defaultBcc)
  - attachments: Array of attachments (optional, same shape as imap_send_email, including contentDisposition/cid for inline images)
  ```

- **imap_forward_email**: Forward an existing email. The subject gets a `Fwd:` prefix unless it already starts with `Fwd:`, `FW:` or the German `WG:`, matched the same way. A reply prefix does not count, so `Re: Budget` is forwarded as `Fwd: Re: Budget`.
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder containing the original email
  - uid: UID of the email to forward
  - to: Forward to email address(es)
  - cc: CC recipients (optional; array or comma-separated string). Addresses
      already in `to`, the account's own addresses and duplicates are dropped
  - text: Additional text to include (optional)
  - bcc: BCC recipients (optional; merged with account defaultBcc)
  - includeAttachments: Include original attachments (default: true)
  ```

### Folder Operations

- **imap_list_folders**: List all folders
  ```
  Parameters:
  - accountId: Account ID
  ```
  Each folder includes its `attributes` (raw IMAP LIST flags) and, when the
  server advertises it, `specialUse` — the RFC 6154 role (`\Sent`, `\Drafts`,
  `\Trash`, `\Junk`, `\Archive`) that identifies a folder independent of its
  localized display name (e.g. "Gesendet" carries `specialUse: "\Sent"`).

- **imap_folder_status**: Get folder information
  ```
  Parameters:
  - accountId: Account ID
  - folder: Folder name

  Returns:
  - messages: { total, new, unseen } — from IMAP STATUS
  - uidvalidity, uidnext
  - flags, permanentFlags: string arrays
  - customKeywords: the mailbox's non-system keywords, usable as the
      `keywords` / `unKeywords` input of imap_search_emails
  ```

- **imap_create_folder**: Create a new IMAP folder/mailbox. Most servers also create any missing parent folders. Returns success even if the folder already exists.
  ```
  Parameters:
  - accountId: Account ID
  - folder: Full folder path to create (e.g. "Archives/2026/2026-05" or "INBOX.Archive")
  ```

- **imap_get_unread_count**: Count unread emails per folder, plus a total.
  The result always includes `complete` (true/false) and `failedFolders`.
  Folders that could not be checked are omitted from `byFolder` (never
  reported as 0), listed by name in `failedFolders`, and `totalUnread` is
  then only the subtotal of successfully checked folders.
  ```
  Parameters:
  - accountId: Account ID
  - folders: Specific folders (optional)
  ```

## Attachment filesystem boundaries

Path-based attachments must be inside `IMAP_DOWNLOAD_DIR` (default
`~/Downloads/imap-attachments`) or explicitly configured `IMAP_ATTACHMENT_DIRS`.
Separate additional roots with `:` on POSIX or `;` on Windows. Use
`imap_upload_file` to stage attachments without granting access to other folders.
Base64 attachments remain supported.

Download `savePath` must stay inside `IMAP_DOWNLOAD_DIR`; relative paths start
at that root. Existing configurations that used other output locations must set
`IMAP_DOWNLOAD_DIR` to the desired output directory. Credential-store paths
(`~/.imap-mcp`) are always denied, including when a broad root is configured.
Symlink leaves are rejected; parent links are accepted only when their canonical
target stays within an allowed root. Configured directories must remain trusted:
this boundary is not a sandbox against another local process concurrently
replacing directory entries.

## Security

- Credentials are encrypted using AES-256-GCM encryption
- Encryption keys are stored separately in `~/.imap-mcp/.key`
- Account configurations are stored in `~/.imap-mcp/accounts.json`
- The store directory, `.key`, and `accounts.json` are written owner-only
  (`0700`/`0600`) so other local users cannot read the key or the credentials
- The web setup wizard's HTTP API never returns stored passwords to the browser
- Downloaded attachments are confined to the downloads directory; sender-supplied
  filenames cannot write outside it
- Never commit or share your encryption key or account configurations

## Development

### Running in Development Mode

```bash
npm run dev
```

### Building

```bash
npm run build
```

### Project Structure

```
src/
├── index.ts           # MCP server entry point
├── services/
│   ├── imap-service.ts    # IMAP connection management
│   ├── smtp-service.ts    # SMTP service for sending emails
│   └── account-manager.ts # Account configuration
├── tools/
│   ├── index.ts          # Tool registration
│   ├── account-tools.ts  # Account management tools
│   ├── email-tools.ts    # Email operation tools (including send/reply/forward)
│   └── folder-tools.ts   # Folder operation tools
└── types/
    └── index.ts          # TypeScript type definitions
```

## Example Usage in Claude

1. **Add an account:**
   "Add my Gmail account with username john@gmail.com"

2. **Check new emails:**
   "Show me the latest 5 emails from my Gmail account"

3. **Search emails:**
   "Search for emails from boss@company.com in the last week"

4. **Send an email:**
   "Send an email to client@example.com with subject 'Project Update'"

5. **Reply to emails:**
   "Reply to the latest email from my boss"

6. **Forward emails:**
   "Forward the email with subject 'Meeting Notes' to team@company.com"

7. **Move an email:**
   "Move the invoice email from INBOX to my Taxes folder"

8. **Manage folders:**
   "List all folders in my email account and show unread counts"

## Troubleshooting

### Connection Issues

- Ensure your IMAP server settings are correct
- Check if your email provider requires app-specific passwords
- Verify that IMAP is enabled in your email account settings
- For sending emails, ensure your account has SMTP access enabled

### Recipients arriving as `["a@x.com","b@y.com"]`

`to`, `cc`, `bcc`, `references` and `uid` accept either a single value or an
array. In JSON Schema that is an `anyOf`, and some MCP clients drop the `anyOf`
before showing the schema to the model — the field then looks untyped or
string-typed, and the client serializes the model's array into a string. The
server used to pass that string straight to nodemailer, which folded the
literal `[` and `]` into the first and last address, so every recipient was
rejected by the receiving mail server (issue #127).

The server now detects a stringified array and restores it, both when
validating tool input and again before composing the message, and logs a
warning to stderr naming the field. Nothing needs to change on your side. If
you want to bypass the client behavior entirely, pass recipients as one
comma-separated string: `"Alice <alice@example.com>, Bob <bob@example.org>"`.

### Search returns nothing although the folder has mail (Strato)

Since mid-2026 Strato's IMAP server (`imap.strato.com`) answers every SEARCH
command with an empty result, while FETCH still works (issue #138). The server
detects this: when a SEARCH comes back empty for a folder that is not empty and
`SEARCH ALL` is empty as well, it fetches the envelopes and applies the
criteria itself. `imap_search_emails`, `imap_find_thread_messages`, the unread counts and the
spam analysis keep working; `imap_get_latest_emails` never needed SEARCH.

Limits of the fallback:

- It is slower — every envelope of the folder is downloaded per search.
- A `body` search downloads and parses each remaining candidate, so it is
  refused above 2000 candidates; narrow it with `since`/`from`/`subject`.
- Deleting tools (`imap_bulk_delete_by_search`, `imap_delete_spam`,
  `imap_delete_by_domain`) do **not** use it and return an error instead. Find
  the messages with `imap_search_emails` and delete their UIDs with
  `imap_bulk_delete`.

### SMTP Configuration

The server automatically configures SMTP settings based on your IMAP provider. If you need custom SMTP settings, you can specify them when adding an account:

```json
{
  "smtp": {
    "host": "smtp.example.com",
    "port": 587,
    "secure": false
  }
}
```

### Common IMAP Settings

- **Gmail**: 
  - Host: imap.gmail.com
  - Port: 993
  - Requires app-specific password

- **Outlook/Hotmail**:
  - Host: outlook.office365.com
  - Port: 993

- **Yahoo**:
  - Host: imap.mail.yahoo.com
  - Port: 993
  - Requires app-specific password

## License

MIT

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

### Review saved drafts and send later

One server installation can manage multiple email accounts. Add each mailbox as a
separate account and use its account ID. Draft references include the account ID;
UIDs alone are never interchangeable between accounts or folders. Read-only mode
includes draft listing, reading and send-attempt inspection, but excludes updates
and sending.

`imap_save_draft` keeps its existing inputs and success/folder fields and now also
returns `draft` and `contentHash`. A draft reference looks like:

```json
{
  "accountId": "account-id-from-imap-list-accounts",
  "mailbox": "Drafts",
  "uid": 123,
  "uidValidity": "1730000000",
  "messageId": "<draft-id@example.test>"
}
```

Use values actually returned by the server, not these examples. `messageId` can
be null on externally created drafts. UIDVALIDITY is a decimal string, avoiding
JavaScript integer precision loss.

| Tool | Inputs | Result / purpose |
| --- | --- | --- |
| `imap_list_drafts` | `accountId`, optional `mailbox`, `limit` (1–100; default 50) | Newest active drafts with references, subject, recipients and SHA-256 hashes. Auto-detects Drafts when mailbox is omitted. |
| `imap_read_draft` | `draft` | Review recipients, text/HTML, attachment metadata, threading, raw MIME base64, current `contentHash` and account defaultBcc. Does not set Seen. |
| `imap_update_draft` | `draft`, reviewed `contentHash`, `patch` | Replace subject/text/HTML/To/Cc/Bcc fields. Omitted fields remain; empty recipient arrays clear them. Returns a **new reference and hash**. |
| `imap_send_draft` | `draft`, reviewed `contentHash` | Send saved MIME, then report the durable attempt and cleanup status. No composition from fresh tool arguments. |
| `imap_get_draft_send_attempt` | original `draft` | Inspect the local attempt even if the source is no longer an active draft. No send or retry. |
| `imap_release_failed_draft_attempt` | original `draft`, reviewed `contentHash` | Archive and release only an exact known failed pre-submission attempt. No mailbox or SMTP action. |
| `imap_reconcile_drafts` | `accountId`, optional mailbox overrides, `limit` (1–500; default 100) | Dry run: classify everything in Drafts against Sent, All Mail and the send journal. Read-only. |
| `imap_clear_sent_draft_status` | `draft`, `contentHash`, optional mailbox overrides | Remove only Draft status from one eligible already-sent message, then verify by readback. |

Workflow: save or list → read and review the complete draft → optionally update →
read/review the replacement → send with that reference and hash. A changed hash,
Message-ID, UIDVALIDITY, missing UID, or inactive draft is rejected. If APPEND
succeeds without UIDPLUS/APPENDUID, save returns a warning and null identity;
list and review the saved message to obtain its reference. Do not repeat APPEND
just because the server did not return an identity.

Updates append a replacement before removing `\Draft` from the exact original.
The original stays in the same mailbox and can be recovered by searching all
messages there and restoring its Draft flag in a mail client. No draft is
expunged or permanently deleted. If retirement fails, both copies remain and the
result reports `originalActive: true`. If APPEND disconnects or times out, its
outcome can be uncertain: inspect the mailbox before repeating the update.
Header-only edits keep MIME body bytes unchanged. Body edits rebuild MIME while
retaining attachment bytes, filenames, MIME types, dispositions, inline Content-IDs
and thread headers. Signed/encrypted drafts cannot be edited by this tool; make a
fresh unsigned draft. This patch interface does not add/remove attachments; use
`imap_save_draft` to compose a new message with a different attachment set.

Sending uses the saved From/To/Cc/Bcc recipients and MIME body, attachments,
inline images, Reply-To, In-Reply-To and References. It checks the configured
allowed sender identities. Current account defaultBcc is applied at send time, including drafts saved by external clients; review the returned accountDefaultBcc along with the draft. Saved and configured blind recipients are deduplicated. Bcc is retained
in the SMTP envelope and optional Sent copy but removed from transmitted headers.
An existing RFC Message-ID is retained; if absent, a generated ID is durably
recorded before SMTP. Resent-* messages, ambiguous From/Message-ID headers and
non-CRLF header blocks (including any lone CR or LF before the header/body
separator) are rejected before send/edit parsing or mutation. Validation never
normalizes the MIME body or attachments.

#### Delivery attempts and recovery

**SMTP cannot guarantee exactly-once delivery.** A disconnect after DATA can
mean the server accepted the message but its acknowledgment was lost. A Sent
copy is evidence for reconciliation, not a universal delivery receipt.

After credential resolution, SMTP connection verification, and a draft reread, the server writes and fsyncs an exclusive attempt before SMTP submission under
`~/.imap-mcp/draft-attempts/`, containing identifiers, hash, Message-ID, timestamp
and state (plus recipient acceptance results when available), but no MIME bodies or credentials. States are:

- `prepared`: persisted before submission; after a crash, delivery may be unknown.
- `failed`: failure before `sendMail` started; no message submission by this attempt.
- `uncertain`: submission started but completion could not be durably confirmed.
- `partial`: SMTP did not acknowledge all recipients; some may have received it.
- `confirmed`: SMTP accepted all envelope recipients, not a guarantee of inbox delivery.

Every existing attempt blocks automatic resubmission. Local checks before the claim can fail without creating an attempt. If the final reread fails after a claim, the attempt is marked failed (if durable recording succeeds). Only an exact `failed` attempt with no evidence of submission can be explicitly released, preserving an audit copy. A fresh review is required before any subsequent send. Prepared, uncertain, partial and confirmed attempts cannot be released.
The logical Message-ID claim is created atomically before its UID record, so a duplicate cannot leave a new prepared UID record. Copies/moves sharing an account and Message-ID are also blocked (source-content
hash is the fallback for drafts without an ID). Reused Message-IDs therefore fail
closed. After confirmation, only the original draft's Draft flag is removed;
cleanup and Sent-copy failures do not trigger another send. The message remains
recoverable in its original mailbox; some clients still show it under Drafts.

#### Clearing Draft status from sent messages

`imap_reconcile_drafts` reports each message in Drafts as one of:

- `unsent_draft`: no send attempt and nothing in Sent. Never changed.
- `held`: a non-confirmed attempt, a local lock or an unverified earlier cleanup.
- `shared_sent_draft`: Gmail only. One Gmail message ID in both Sent and Drafts, a
  confirmed attempt with the same hash, All Mail labels showing Sent and Draft, and
  no remaining `\Draft` flag.
- `sent_residual_flag`: ordinary IMAP. A confirmed attempt, one Sent copy with the
  exact Message-ID, and a leftover `\Draft` flag.
- `separate_sent_copy`: Gmail only. Sent holds a different message. Report only.
- `sent_unverified`: Sent and the journal do not both confirm the send. Report only.
- `retired`: ordinary IMAP, no `\Draft` flag. Nothing to do.
- `uncertain`: anything ambiguous. Report only.

`imap_clear_sent_draft_status` is registered only when
`IMAP_MCP_ENABLE_DRAFT_CLEANUP` is truthy. It acts only on `shared_sent_draft` and
`sent_residual_flag`, re-checking the evidence first. Gmail removes the `\Draft`
label through All Mail; ordinary IMAP removes the `\Draft` flag and the message stays
in its Drafts folder, because leaving it would need a move or delete. Neither path
deletes, moves, expunges, appends or sends.

The operation is recorded in the attempt's `statusCleanup` before the store, and
readback must show that only Draft status changed. A store happens at most once:
a later call on an unverified cleanup only re-reads it, and marks it `verified`
if the mailbox now proves it. Anything else stays held for an operator.

Gmail behavior has so far been tested only against a mock of Gmail's documented
IMAP extensions. Test on a disposable mailbox before using this on a real one.

To reconcile, inspect `imap_get_draft_send_attempt`, then check the provider's Sent
folder, SMTP logs and recipient-level results using its Message-ID and timestamp.
Absence from Sent alone does not prove non-delivery. There is deliberately no
"force retry" or automatic journal reset tool for unknown deliveries. An operator must establish the
outcome before any intentional fresh send. Preserve the journal; deleting it,
changing account IDs, or running independent installations with separate journals
removes duplicate protection. Duplicate protection applies only to one host with a persistent home directory and the same account IDs; separate hosts, containers without persistent home storage, or independent journals are not coordinated. Share the same local journal between processes using the same account IDs. Use a local filesystem supporting exclusive creation, atomic hard links, atomic rename and file/directory fsync; failures stop sending. Network filesystems and cross-host coordination are not supported. A crash may leave a `.lock` file;
only an operator should remove that lock after stopping the relevant process and
reconciling the attempt. Keep `.json` and `.message` records intact.

IMAP and SMTP cannot form a single atomic transaction. The source is rechecked
immediately before submission and before cleanup, but another mail client can
change/delete a draft between checks. Sending uses the reviewed snapshot, never
a fresh unreviewed composition. The safeguards apply to these saved-draft tools;
legacy `imap_send_email` remains a separate composition/send operation.

For Gmail, SMTP already saves a Sent copy. Configure that account with
`saveToSent: false` to avoid an extra IMAP Sent append. Other providers may need
`saveToSent: true` and an optional `sentFolder`. This documentation changes no
account or mailbox settings. Authentication remains the existing password/app-
password implementation; OAuth is not wired here. The MCP transport remains
stdio; remote access, OAuth and deployment are outside this feature.
