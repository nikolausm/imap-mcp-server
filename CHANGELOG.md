# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- Stored credentials are encrypted with AES-256-GCM, which also detects tampering. Credentials saved by older versions (AES-256-CBC) are still read, and are re-encrypted the next time the account store is saved. **Versions 2.5.0 and older cannot read a store after that.** Tests in `tests/account-manager.test.ts`.
- Setup wizard: in network mode the token exchange always redirects to `/` and sets the cookie from the server's own token. The Tailwind stylesheet is loaded with an integrity hash.
- Build and install scripts: `npm ci --ignore-scripts`, third-party GitHub Actions pinned to commits, HTTPS-only downloads, and no unpinned npm upgrade in the release job.

### Fixed
- Setup wizard: editing an account without typing a new password no longer sends a placeholder password to the mail server. Form labels are linked to their fields for screen readers, and a failure to start the server is reported.

## [2.5.0] - 2027-01-01

No tool was renamed or removed. Two new tools, `imap_get_dmarc_report` (read-only) and `imap_save_reply_draft`.

### Added
- `imap_save_reply_draft` (#235): saves a reply as a draft with the original quoted like Outlook's Reply / Reply All (header block, the original's formatted HTML and `<head>` styles, inline images re-attached under their Content-IDs). The original is read on the server, so long threads keep their layout without passing through the caller. An HTML-only reply also gets a generated plain-text part; malformed `cid:` escapes in the original don't stop the draft; `uid` must be a whole number from 1 to 2^32-1. Not in `READ_ONLY_TOOLS`. Never sends. `replyAll` defaults to `false`, like `imap_reply_to_email`; the subject uses the shared `replySubject()` helper, so an existing `Re:`/`AW:` prefix is not stacked (#203); an unknown `timeZone` is rejected with a clear error before any mailbox access.
- `imap_get_dmarc_report` (#234): read-only tool (in `READ_ONLY_TOOLS`) that decodes DMARC aggregate report attachments (.zip incl. data descriptors, .xml.gz, .xml) into totals, per-report metadata and a cross-report `issues` list. No new dependencies (zlib only). Every input path is bounded: the email's server-reported size is checked before it is downloaded or MIME-parsed (8 MB), then attachments per email (10), email bytes per call (40 MB), attachment size, ZIP entry count, decoded size per report (raw XML, gzip, stored and deflated ZIP entries, checked against both the declared and the actual size), decoded total per call, UIDs per call, and records/issues returned. Record counts must be non-negative safe integers and every total is overflow-checked; a malformed report is returned as an error, never as a pass. The XML is read in one forward pass, so unclosed or unterminated tags cannot make parsing quadratic. No network access other than IMAP. Tests in `tests/dmarc.test.ts`.
- `ImapService.getAllAttachments()`.
- `imap_copy_email` copies messages to another folder in the same account with IMAP `COPY` (#222). The tool itself issues no `MOVE`, `\Deleted` flag, `EXPUNGE` or `DELETE`. It takes an explicit source folder, UIDs and an existing destination. It refuses, without copying, when the destination is missing (it is never created), when the source is missing, when source and destination are the same folder, when either is a `\Noselect` folder that only groups others, when the source is Trash or Spam (on Gmail a copy out of them restores the message), or when the UIDs are not positive integers or number more than 1000. Because some providers turn a copy into a move server-side, every destination goes through a copy policy first, and nothing is sent on refusal. Trash and Spam destinations, and system folders (special-use `\Sent`, `\Drafts`, `\Archive`, `\All`, `\Flagged`, `\Important`, taken from the server's LIST response whatever the folder's name), are refused on every server, before any provider rule. On Proton Mail Bridge only `Labels/<name>` is allowed: `Folders/<name>` and INBOX are refused, because once Bridge syncs, a copy into `Folders/<name>` removes the message from its original folder. On Gmail, user labels are allowed and `[Gmail]/...` system folders and INBOX are refused. On any other server the copy needs `acknowledgeSourceMayChange: true`, which never overrides any other refusal. The provider rules describe how a provider is expected to behave, not a guarantee about a particular server, and are data on the existing provider registry (`copyBehavior` on the `gmail` and `protonmail` entries in `src/providers/email-providers.ts`). An account's provider is its new optional `provider` field (a registry id), or the registry entry matching its IMAP host; the response reports it together with `copyRule` (`label_destination` or `acknowledged`). When `IMAP_MCP_MOVE_ALLOWED_FOLDERS` is set it also applies to the copy destination: any other target is refused with `destination_not_allowed` before any IMAP call, also with `acknowledgeSourceMayChange: true`. UIDs are checked against the source first, so a missing UID reports `failed` instead of a silent no-op. Each UID reports `copied`, `failed`, `uncertain` or `not_attempted`, with `uidMap` only when the server provides one. After the first uncertain outcome (connection lost mid-copy) the tool stops and nothing is retried, so a copy is never duplicated. The tool is a write tool, so it is not available under `IMAP_MCP_READ_ONLY`. It shares `isNonSelectable` (`src/utils/search-folders.ts`) with the cross-folder search, which now also treats `\NonExistent` folders as unselectable and skips them. Tests in `tests/copy-policy.test.ts`, `tests/email-tools-copy.test.ts`, `tests/imap-service.test.ts` and `tests/tool-access.test.ts`.
- Accounts take an optional `provider` field holding a provider registry id (`gmail`, `protonmail`, ...). The setup wizard saves the provider card you pick; `imap_add_account` and `imap_update_account` accept it (empty string clears it), and `imap_list_accounts` shows the provider in effect. When unset, the provider is recognised by IMAP host, as before. Tests in `tests/account-tools-provider.test.ts` and `tests/web-server-account-provider.test.ts`.

### Changed
- imapflow 2.15.2 (#256).
- nodemailer 11 (#257). Its new address parser rejects malformed addresses instead of guessing one inside them; well-formed `john@example.com` / `John <john@example.com>` are unaffected.
- Installs straight from Git (`npx github:nikolausm/imap-mcp-server`, MetaMCP) build `dist/` through a `prepare` script (#255).

### Fixed
- `imap_save_reply_draft`: the text/plain part written from HTML-only new text is no longer Markdown-escaped (#263; `report_2026.pdf` stayed `report\_2026.pdf`). New helper `htmlToPlainText()` in `src/services/html-to-markdown.ts`, shared with the forward drafts of #194.

### Security
- HTML to Markdown conversion (`imap_get_email` by default, #263) no longer blocks on crafted mail. The DOM parser took time quadratic in nesting depth (10k nested `<div>`s ~1.4 s, 10k nested tables ~4 s, 30k did not finish). Nesting depth and total nesting work are now estimated in one linear pass before parsing; past the limit (256 levels) the body falls back to a linear tag-strip.
- `normalizeWhitespace()` is linear: a run of spaces not followed by a newline made its regexes quadratic (40k spaces ~5 s, 200k ~2 min), for text/plain bodies too.

## [2.4.0] - 2026-12-27

No tool was renamed. The new `cc` inputs are optional; `imap_get_unread_count` gains two response fields.

### Added
- `imap_reply_to_email` and `imap_forward_email` accept an optional `cc` (#219, #220). It is parsed with Nodemailer's address parser, merged with the reply-all Cc, and addresses already in To, duplicates and the account's own addresses are dropped. Without `cc` nothing changes. Tests in `tests/reply-forward-cc.test.ts`.

### Fixed
- `imap_get_unread_count` no longer reports folders it could not read as `0` unread (#246, #247). Such folders are left out of `byFolder`, every response includes `complete` (true/false) and `failedFolders` (folder names, empty on success), and when `complete` is false `totalUnread` is the subtotal of the folders that were checked. A caller that expected every requested folder as a key in `byFolder` should check `failedFolders`. Tests in `tests/folder-tools-unread-count.test.ts`.

## [2.3.0] - 2026-12-27

### Security
- Confine path-based attachments and download targets to configured directories.
  Canonical path checks reject out-of-root targets and credential-store access;
  uploads and default download names use the same validation. Attachment bytes
  are captured before SMTP composition instead of deferring a filesystem read.
- Migration: stage files with `imap_upload_file`, or configure trusted additional
  attachment roots with `IMAP_ATTACHMENT_DIRS`. Set `IMAP_DOWNLOAD_DIR` for the
  desired download destination; relative `savePath` values start at that root.
  The default tool permissions and credential-storage format are unchanged.

### Added
- `IMAP_MCP_MOVE_LOG`: optional CSV audit log of `imap_move_email` (one row per message: sender, subject, date, Message-ID, old/new UID, status, and a new optional `reason` input). A new file is created owner-only (0600), and its header atomically via a hard link, so concurrent writers produce one header. Rows are serialized within a process. Formula-like cells are neutralized. A failed write is reported as `logWarning` and never fails the move. `logged`/`logWarning` appear only when the variable is set. No tool was renamed and no existing shape changed. Tests in `tests/email-tools-move-log.test.ts`.
- `ImapService.fetchEnvelopesForUids()` (decoded sender/subject/date/Message-ID for given UIDs).
- `IMAP_MCP_MOVE_ALLOWED_FOLDERS`: optional allowlist of destination folders for `imap_move_email`. Other targets are refused before any IMAP call, including folder creation, so an unattended agent can be limited to, say, `Trash`. Names are matched exactly (INBOX case-insensitively, per RFC 3501). No tool was renamed and no input or output shape changed. Tests in `tests/email-tools-move-allowlist.test.ts`.

### Fixed
- `imap_reply_to_email` and `imap_forward_email` no longer stack subject prefixes (#203). An existing `Re:`/`AW:` (reply) or `Fwd:`/`FW:`/`WG:` (forward) prefix is recognized case-insensitively with optional whitespace before the colon, so `RE: Budget` stays `RE: Budget` instead of becoming `Re: RE: Budget`. Only the prefix for the same operation is suppressed: forwarding `Re: Budget` still gives `Fwd: Re: Budget`. Shared helper in `src/utils/subject-prefix.ts`; tests in `tests/subject-prefix.test.ts`.

## [2.2.0] - 2026-10-09

No tool was renamed, and no existing input or output shape changed. The new `from` and `allowedFrom` fields are optional. Local use of the setup wizard is unchanged.

### Security
- The setup wizard (`imap-setup`) now listens on `127.0.0.1` only. It used to bind to all interfaces, and its loopback `Host` check only stopped browsers. Anyone on the same network could send `Host: localhost` with `curl` and reach the account API while the wizard was running, for example to point an account's IMAP host at their own server.
- To use the wizard from another machine, either use an SSH tunnel or bind it to the network with `imap-setup --host 0.0.0.0` / `IMAP_MCP_BIND`. In that mode every request needs an access token, which is generated per start and printed as part of the URL (or fixed via `IMAP_MCP_WIZARD_TOKEN`). The token is exchanged for an HttpOnly, SameSite=Strict cookie, or sent as `Authorization: Bearer`. Cross-origin requests are refused. Remote access in a browser previously failed with 403 anyway. The loopback bind comes from #189 by @jmagly. Tests in `tests/web-server-remote-bind.test.ts`.

### Added
- Send-as aliases (#192). `imap_send_email`, `imap_save_draft`, `imap_reply_to_email` and `imap_forward_email` accept an optional `from`. Accepted senders are the account's email, its login (if that is an email address), and addresses configured in the new optional `allowedFrom` account field (set via `imap_add_account` / `imap_update_account`). The value must parse to exactly one mailbox, so multiple addresses, groups and CR/LF header injection are rejected. Addresses are matched case-insensitively, and the display name is kept. Reply-all also leaves out configured aliases. `allowedFrom` is an application-level guardrail, not a security boundary: the SMTP server enforces the real sender policy.

### Changed
- Runtime dependencies: `imapflow` 2.2.1, `nodemailer` 10.0.13, `mailparser` 3.9.33, `@modelcontextprotocol/sdk` 1.31, `dotenv` 18.0.5, `chalk` 6.0.1 (#193).

## [2.1.1] - 2026-10-08

No tool was renamed, and no input or output shape changed. `imap_get_email` returns three additional fields.

### Fixed
- `imap_reply_to_email` with `replyAll: true` replied to the sender only (#188). Cc recipients are kept now, `Reply-To` is honoured, the account's own addresses and duplicates are removed, and `References` carries the full parent chain (RFC 5322 §3.6.4) so threads no longer split. `imap_get_email` additionally returns `cc`, `replyTo` and `references`. Tests in `tests/reply-all.test.ts`.
- `imap_send_email` stored the Sent copy with a different Message-ID from the delivered message (#187). The Message-ID and Date are now generated once and used for the SMTP send, the Sent copy and the return value.
- The MCP handshake (`serverInfo.version`) and the setup wizard's `/api/health` endpoint reported a hard-coded `1.0.0` for every release. Both now read the version from `package.json` at runtime. Tests in `tests/package-version.test.ts`.

### Security
- Dependency advisories cleared — `npm audit` reports 0 vulnerabilities again. The ones on a **runtime** path: `@modelcontextprotocol/sdk` → `^1.32.1` (GHSA-6qxp-vccf-f47h; the affected code is the SDK's OAuth *client*, which this server does not use, but the floor is raised so installs never resolve a flagged version) and `proxy-addr` → 2.0.8 (critical, reached via `express` in the setup wizard's local web server). Dev-only: `source-map-js`, `fast-uri` (override → `^3.1.8`) and `brace-expansion` (override → `^5.0.12`).
- Removed the unused `nodemon` dev dependency. Nothing referenced it, and it was the only path to the vulnerable `braces` via `chokidar` 3.

### Changed
- The release workflow now also creates the GitHub Release for the tag, with the matching CHANGELOG section as notes. v1.6.0 to v2.1.0 had been published to npm without one.

## [2.1.0] - 2026-09-26

No tool was renamed, and no existing input or output shape changed. The new
fields below are optional.

### Added
- `allowStartTLS` account option (#158). Setting `tls: false` only turns off implicit TLS. imapflow still upgrades via STARTTLS whenever the server advertises it, and checks the certificate against the host you connected to. Shared hosts such as DreamHost advertise STARTTLS behind a wildcard certificate that does not match, so plain accounts failed there. Set `allowStartTLS: false` to stay on the plain connection. Available in `imap_add_account`, `imap_update_account` and `imap_list_accounts`. Defaults to `true`, so existing behavior is unchanged.
- Outgoing attachments are validated before SMTP is contacted (#161). Invalid base64, unreadable paths, missing filenames, ambiguous sources, and inline attachments without `cid` now fail with a clear error. Base64 wrapped at 76 columns is accepted. `imap_send_email` gains an optional `dryRun` that validates attachments and builds the MIME without sending anything. Successful sends and dry runs report `attachmentCount` and `attachmentDiagnostics`: filename, type, size, source, disposition and cid, but no content and no local paths.

### Fixed
- `imap_search_emails` and the other SEARCH-based tools work again on Strato (#138). Strato's IMAP server returns an empty result for every SEARCH, while FETCH still works. When a SEARCH comes back empty for a folder that is not empty, and `SEARCH ALL` is empty as well, the server now fetches the envelopes and applies the criteria itself. This covers `imap_search_emails`, `imap_find_thread_messages` (In-Reply-To/References matched over fetched headers), unread counts and spam analysis. A `body` search parses only the candidates left after the other criteria, up to 2000. The deleting tools (`imap_bulk_delete_by_search`, `imap_delete_spam`, `imap_delete_by_domain`) deliberately do not use this fallback and return an explicit error instead. On servers where SEARCH works, the only change is one extra `SEARCH ALL` when a search finds nothing. Tests in `tests/imap-service-search-fallback.test.ts`.
- `imap-setup` wrote a path relative to the current directory into `claude_desktop_config.json`, so a globally installed wizard produced a server path that did not exist and Claude Desktop reported only `Connection closed` (#177, #178). The path is now resolved from the module's own location, and the absolute Node binary (`process.execPath`) is written instead of a bare `node`. Apps started from the macOS GUI do not inherit the shell PATH.
- `imap_save_draft` and the Sent copy of `imap_send_email` failed on strict servers such as Cyrus for any multi-line body (#170). Text and HTML bodies are now normalized to CRLF before composing. SMTP delivery itself was never affected.
- `imap_download_attachment` finds attachments whose names arrive in Unicode NFD form, which macOS senders use, when given the NFC spelling (#168). A `contentId` also works without angle brackets.
- An attachment without `contentType` keeps nodemailer's extension-based type detection again, so a `.pdf` goes out as `application/pdf`.
- `imap_save_draft` and Sent-folder copies now keep `Bcc` headers in the stored MIME. Nodemailer's `MailComposer` omits Bcc from the built message by default (SMTP envelope only), so even when `defaultBcc` / a call-site `bcc` was merged into the composer, the appended draft or Sent copy had no `Bcc:` line and mail clients showed an empty BCC field. `SmtpService.composeRaw` now sets `keepBcc` on the compiled message. SMTP delivery was already correct; only the IMAP-stored copy was missing the header. Tests in `tests/smtp-service-compose-raw-bcc.test.ts`.

### Changed
- Dependency majors: `imapflow` 1.7 → 2.0, `nodemailer` 9 → 10, `dotenv` 17 → 18. dotenv now writes its status line to stderr instead of stdout, so it can no longer interfere with the stdio MCP channel. Dev dependency: `vitest` 5.

### Security
- Two dependency advisories cleared — `npm audit` reports 0 vulnerabilities again, with no source changes. `html-to-text` → `^10.0.1` pulls in `deepmerge-ts` 8.0.1 (GHSA-ggr8-5vv4-36mx, stack exhaustion when merging recursive object graphs); this is the one that matters, because it sits on a **runtime** path via `mailparser` → `html-to-text`. `mailparser` pins `html-to-text` to exactly `10.0.0`, so the fix cannot arrive on its own — the override deliberately supersedes that pin. Upstream 10.0.1 is a patch whose only change is that same `deepmerge-ts` bump. `nanoid` → `^3.3.18` (GHSA-2v37-7h3g-55p8, custom generators can loop indefinitely when size is zero) is dev-scope only, reached through `vitest` → `vite` → `postcss`.

  As in #144, the CI `security` job (`npm audit --audit-level=high`) had started failing on `main` itself, which turns every open pull request red regardless of its content and blocks `dependabot-auto-merge.yml`.

## [2.0.0] - 2026-08-05

Major only because of the Node requirement. **No tool was renamed, and no tool's
input or output shape changed** — if you are already on Node 22.12 or newer,
upgrading from 1.6.0 needs no changes on your side.

### Breaking Changes
- **Minimum supported Node.js is now 22.12** (previously documented as 18). Check yours with `node --version`; if it is older, upgrade Node or stay on 1.6.x.

  This formalizes what the dependency tree already required rather than introducing a new restriction: 11 runtime packages already excluded Node 18 — four of them direct dependencies — and `commander@15` needs >=22.12, while CI still tested on 20.x. That job passed only because npm's `EBADENGINE` is a warning and the tests never reach the affected code. Node 18 reached end-of-life in April 2025, Node 20 in April 2026.

  `package.json` now declares `engines.node`, which it never did before, and the CI matrix moves to 22.x/24.x.

### Added
- `tests/node-engines.test.ts` guards the advertised Node floor against the actual runtime dependency tree. npm does not do this itself: it validates a dependency's `engines` against the Node performing the install, not against the floor the package declares — so a dependency requiring a newer Node installs silently and only breaks on a user's older runtime. That gap is how #108 reached users. The test walks the lockfile's runtime entries and fails with the offending package names when any of them needs more than we advertise. Dev dependencies are excluded.

### Changed
- `chalk` 5.6.2 → 6.0.0 (#134). Used only for coloured console output in `imap-setup`. It requires Node >=22, which the new floor covers.

### Fixed
- `imap_get_latest_emails` no longer depends on IMAP SEARCH (#138). Opening a mailbox already reports how many messages it holds, and IMAP orders sequence numbers by arrival — so the newest `count` messages are just the tail of that range. The tool used to call `client.search({ all: true })` first and return `[]` whenever that came back empty, which is what a Strato mailbox does despite reporting a non-zero message count via STATUS. Fetching the tail by sequence number instead removes one round-trip on every call and makes the tool independent of the server's SEARCH behavior. The SEARCH path is kept as a fallback for the case where the mailbox metadata is unavailable. Tests in `tests/imap-service-latest-no-search.test.ts`. Criteria-based `imap_search_emails` still requires SEARCH and is unaffected.

## [1.6.0] - 2026-08-05

### Added
- Optional per-account `defaultBcc` (#143). Set a BCC once on the account — e.g. your own inbox as an archive copy — and every `imap_send_email`, `imap_save_draft`, `imap_reply_to_email` and `imap_forward_email` includes it automatically. Configured via `imap_add_account` / `imap_update_account` (an empty string or empty array clears it) and the web wizard. A call-site `bcc` still works and is merged in: explicit addresses first, then the defaults, deduplicated case-insensitively on the bare address so `Archive@Me.com` and `archive@me.com` collapse into one. `imap_reply_to_email` and `imap_forward_email` gain an optional `bcc` parameter, which they previously lacked. Tests in `tests/default-bcc.test.ts`.
- Environment-variable overrides for account credentials (#135). IMAP/SMTP username and password of an **existing** account can be supplied at runtime via `IMAP_MCP_ACCOUNT_<NAME>_IMAP_USERNAME` / `_IMAP_PASSWORD` / `_SMTP_USERNAME` / `_SMTP_PASSWORD`, so secrets can come from a password manager or CI secret store instead of `accounts.json`. `<NAME>` is the account name uppercased with every non-alphanumeric character replaced by `_`. Overrides are in-memory only and never written back. The variables are consumed once in the `AccountManager` constructor — captured into an encrypted cache and deleted from `process.env` so the plaintext does not linger where it could be inherited by child processes. The setup wizard gains a "Do not save to config" checkbox per credential field and displays the exact variable name to export. When a credential is marked env-managed but the variable was not set at startup, `ImapService.connect` / `SmtpService.createTransporter` now fail with the missing variable's name (`src/utils/env-credentials.ts`) rather than dialing out with a blank credential and surfacing a generic authentication failure. Tests in `tests/account-manager.test.ts` and `tests/env-credentials.test.ts`.

### Fixed
- `imap_folder_status` no longer throws `Cannot read properties of undefined (reading 'total')` (#138). The handler read node-imap's `box.messages.total` / `.new` / `.unseen` off the result of `mailboxOpen()`, but imapflow's `MailboxObject` has no `messages` property at all — so the tool failed on **every** provider, not just Strato. Counts now come from IMAP STATUS via `ImapService.getFolderStatus()` (which also supplies the RECENT and UNSEEN values `mailboxOpen()` never reports), issued before SELECT because RFC 3501 discourages STATUS against the currently selected mailbox. Two further shape bugs in the same response are fixed alongside: `uidvalidity` / `uidnext` were read in the wrong case (`box.uidvalidity` vs imapflow's `uidValidity`) and always serialized as `undefined`, and `flags` / `permanentFlags` are `Set`s that `JSON.stringify` rendered as `{}` — both now emit real values, the flag lists as arrays. Output keys are unchanged. The bug survived because `tests/folder-tools-status.test.ts` mocked `selectFolder` with node-imap's shape; the mock now mirrors imapflow's `MailboxObject` and all seven cases fail against the old implementation.
- `npm run web` no longer exits silently on Windows (#136). The CLI entry-point guard in `src/web/server.ts` compared `import.meta.url` against `` `file://${process.argv[1]}` ``; on Windows that yields `file://C:\...\server.ts` while `import.meta.url` is `file:///C:/.../server.ts`, so the two could never match and the process exited 0 without starting the server. Uses `pathToFileURL(process.argv[1]).href`, which normalizes identically on every platform.
- Recipients passed as an array no longer bounce (#127). `to`/`cc`/`bcc`/`references`/`uid` are Zod unions, which the SDK renders as JSON Schema `anyOf`; some MCP clients drop the `anyOf` before showing the schema to the model and then serialize the model's array into a string, so the server received `'["a@x.com","b@y.com"]'`. nodemailer folded the literal brackets into the first and last address (`<"[ alice"@example.com>`), and every recipient was rejected by the receiving MTA — a silent 100% delivery failure. New `parseSerializedArray` helper (`src/utils/array-input.ts`) restores the array, applied both as a Zod `preprocess` on every affected tool input and again in `SmtpService.toMailOptions()` so no caller path can reach nodemailer with a bracket string. Recovery is logged to stderr (field name and item count only, never the addresses). Real arrays, plain addresses, comma-separated strings and domain literals (`user@[192.168.1.1]`) are untouched, and the published tool schemas are unchanged. Tests in `tests/serialized-array-input.test.ts`.
- Sent-folder save failures are reported instead of swallowed, plus a per-account `sentFolder` override (#126). A copy of an outbound message that failed to append to Sent used to be silently dropped, so the tool reported plain success while nothing landed in the folder. Send/reply/forward now surface the save outcome, and an account can name its Sent folder explicitly for providers whose special-use flags are unreliable.

### Security
- All open dependency advisories cleared — `npm audit` reports 0 vulnerabilities (#144). Resolves 9 Dependabot alerts (2 high, 7 medium), all in transitive dependencies, with no source changes: `@modelcontextprotocol/sdk` → `^1.30.0` (whose widened `@hono/node-server` range makes the 2.x override resolvable), `hono` → `^4.13.0` (CORS ReDoS, `hono/jsx` cross-request context leak, `cx()` XSS bypass, API-Gateway header de-duplication), `@hono/node-server` → `^2.0.5` (`serve-static` path traversal on Windows via `%5C`), `fast-uri` → `^3.1.4` (host confusion via backslash authority / failed IDN canonicalization), `ip-address` → `^10.4.0` (SSRF and trust-boundary bypass via leading-zero octets, CIDR suffix, and IPv4-mapped/NAT64 misclassification), plus the dev-scope `brace-expansion` → `^5.0.9` and `postcss` → `^8.5.23`. The CI `security` job had been failing on `main` itself, which turned every open pull request red regardless of its content.

### Tests
- New `tests/serialized-array-input.test.ts` (23 cases) covering the recovery helper itself, the tool schemas (`imap_send_email`, `imap_save_draft`, `imap_forward_email`, `imap_mark_as_read`, `imap_move_email`), the published JSON Schema staying byte-identical, and the composed MIME header via `SmtpService.composeRaw` — including the negative cases that must stay untouched.
- New `tests/env-credentials.test.ts` (12 cases) covering the env-variable naming, the unset-variable guard for both the IMAP and SMTP paths, and parity between the server-side `envVarName()` and its copy in `public/js/app.js` (the wizard is a static asset and cannot import the module).

## [1.5.1] - 2026-07-16

Released without changelog entries at the time; recorded here retroactively. The
entries below shipped in 1.5.1, not in 1.6.0. 1.5.2 followed the same day with a
further credential-scrubbing fix for the web wizard's account routes.

### Added
- `includeBody` option on `imap_search_emails`, `imap_get_latest_emails`, and `imap_find_thread_messages` (#106). When set, the response includes the parsed body alongside the existing headers in a single tool call — no more N+1 round-trips of `search → N × imap_get_email`. Backed by three new optional params: `includeBody` (default false), `bodyFormat` (`markdown`/`text`/`html`/`auto`, default `markdown`), `bodyMaxLength` (per-field cap, default 10000). The body-rendering path is shared with `imap_get_email` via a refactored `buildEmailContentFromSource` helper. **Documented limitation:** `includeBody` is honored on the single-folder search path only; the cross-folder path keeps the lightweight header shape to avoid multiplying source-byte fetches across folders — follow up with `imap_get_email` for the specific uids whose bodies you need.
- Batch UID support on `imap_move_email`, `imap_mark_as_read`, and `imap_mark_as_unread` (#106). `uid` now accepts either a single UID or an array of UIDs. Batch moves go through a single `imap_move` per UID with per-uid results attributed in the response; batch flag operations use one IMAP STORE sequence-set (atomic at the server level). Single-UID callers see the legacy response shape unchanged.
- New `SearchOptions` interface in `src/types/index.ts` (with `DEFAULT_BODY_MAX_LENGTH` / `DEFAULT_BODY_FORMAT` constants) so search-criteria and output-shaping options stay cleanly separated.

### Fixed
- `imap_search_emails` single-folder path now returns the **newest** matches when `limit` cuts the result (#107). The service returns UIDs in ascending order (oldest first), and the tool used to `slice(0, limit)` directly, so callers received the oldest matches. Sort by `internalDate` DESC before applying `limit`, matching the cross-folder search path. Tests in `tests/email-tools-search-all.test.ts`.
- `imap-setup` CLI no longer crashes with `SyntaxError: Invalid regular expression flags` on Node 18 (#108). The crash was triggered transitively by `ora@9` → `string-width@8.2.1`, which uses the regex `/v` flag (Unicode set mode, requires Node ≥20). Pinned `string-width` to `^7.2.0` via npm `overrides`; tests in `tests/dependencies.test.ts` walk `node_modules` to ensure no transitive copy of `string-width@8.x` sneaks back in.

### Tests
- New `tests/email-tools-include-body-and-batch.test.ts` (14 cases) covering backwards compat + `includeBody` propagation + body-format options + batch UID happy path and partial failure. Existing `tests/email-tools-search-all.test.ts` and `tests/email-tools-thread.test.ts` updated to match the new option-arg shapes.

## [1.5.0] - 2026-06-27

### Added
- `imap_search_emails` cross-folder search (based on #92 by @jrejaud). New optional `searchAllFolders` flag scans every selectable mailbox at once — catching messages filed away by rules into custom folders — instead of only `folder`. Trash/Spam/Drafts and non-selectable (`\Noselect`) folders are skipped by default and can be opted back in via `includeTrash`/`includeSpam`/`includeDrafts`. Noisy folders are detected via RFC 6154 SPECIAL-USE flags with a name-based fallback (leaf-aware, case-insensitive). Results gain a per-message `folder` field plus `foldersSearched`, and any folder that fails to open is reported in `foldersErrored` rather than silently swallowed (a 0-result answer is never ambiguous). Default single-folder behavior is unchanged. Helper extracted to `src/utils/search-folders.ts`; tests in `tests/search-folders.test.ts` and `tests/email-tools-search-all.test.ts`.

### Changed
- Dependency updates (applied directly; Dependabot couldn't rebase its PRs due to a resolver issue with vitest 4's wasm bindings): `zod` 3 → 4, `typescript` 5 → 6, `commander` 14 → 15, `open` 10 → 11, `ora` 8 → 9, `@types/node` 24 → 26. TypeScript 6 needed `ignoreDeprecations: "6.0"` for the `node` module-resolution mode. `pdf-parse` was intentionally **not** upgraded to 2.x (breaking ESM rewrite that removes the `pdf-parse/lib/pdf-parse.js` entry point this server uses).

### Fixed
- CI `lint` job (`tsc --noEmit`) no longer OOM-kills. The root cause was the deep `registerTool` + zod-3 generic instantiation (`TS2589`); upgrading to **zod 4** (flatter types) makes the type-check finish in <1s instead of OOM-ing. As a result the interim heap workaround and all 9 `@ts-expect-error TS2589` suppressions were removed, and main's CI is green again.

## [1.4.0] - 2026-06-27

### Added
- Selective tool access via environment variables (Issue #87). `IMAP_MCP_READ_ONLY` (truthy: `1`/`true`/`yes`/`on`) registers only the safe, read-only subset — searching, reading, listing folders, unread counts, and spam analysis — and exposes no tool that sends mail, deletes/moves messages, changes flags, or edits accounts. `IMAP_MCP_ENABLED_TOOLS` is a comma-separated allowlist (case-insensitive, `imap_` prefix optional) that takes precedence over `IMAP_MCP_READ_ONLY`. With neither set, all tools are registered (unchanged default). Unknown tool names are ignored with a warning on stderr. Gating is applied in `src/tools/index.ts` via a server wrapper, so individual tool files are untouched. Tests: `tests/tool-access.test.ts`.

## [1.3.0] - 2026-06-17

### Added
- `imap_find_email_by_message_id` tool — resolve a stable RFC822 Message-ID to its current `{folder, uid}` across folders, robust to the message having been moved/archived (IMAP UIDs are folder-relative). Gmail `\All` fast path; generic INBOX → `\Archive` → `\Sent` → remaining folders. Exact-match verification against `envelope.messageId` rejects HEADER substring false-positives. Returns basic envelope + `foldersSearched` diagnostic.
- `messageId` search criterion on `imap_search_emails` (maps to IMAP `HEADER MESSAGE-ID`, substring-matched).
- `imap_get_email` options to control body and text-attachment output (`maxContentLength`, `includeAttachmentText`, `maxAttachmentTextChars`).
- Text attachment preview fields in email payloads (`attachments[].textContent`, `attachments[].textContentTruncated`).
- `imap_get_email` `bodyFormat` parameter (`markdown` default, `text`, `html`, `auto`) and a `markdownContent` body field. The body is converted to clean Markdown server-side (Turndown + the GFM strikethrough plugin), with email-specific rules: layout tables flattened, hidden/preheader nodes stripped, `<img>` reduced to its alt text, tracking URLs shortened.

### Changed
- `imap_get_email` now reports body truncation via `contentTruncated`.
- `imap_get_email` returns the body as Markdown by default and omits raw `htmlContent` unless `bodyFormat: "html"` is requested, so large HTML emails (a single marketing mail can be ~119k characters of markup) no longer cross the MCP boundary. `textContent` is still included for backward compatibility.
- Text extraction only runs for text-like attachments and enforces size limits to avoid binary bloat.

### Fixed
- Reconnect after an idle connection drop no longer fails with `Can not re-use ImapFlow instance`. ImapFlow instances are single-use, so `ImapService.ensureConnected` now tears down the dead client and constructs a fresh `ImapFlow` (via `connect()`) instead of calling `.connect()` on the stale object. This affected every multi-step IMAP workflow where the socket idled out between two tool calls (e.g. an `imap_connect` followed minutes later by an `imap_move_email`). Regression test: `tests/imap-service-reconnect.test.ts`.

## [1.1.0] - 2025-12-18

### Security
- **Fixed all high severity vulnerabilities** (Issue #1)
  - Replaced `node-imap` with `imapflow` - a modern, actively maintained IMAP library
  - Updated `@modelcontextprotocol/sdk` to v1.25.1
  - Updated `body-parser` and `nodemailer` to patched versions
  - Result: 0 vulnerabilities (was 3 high)

### Fixed
- **IMAP disconnect during deletion** (Issue #3)
  - Added connection state tracking with automatic reconnection
  - Implemented retry logic with max 3 attempts
  - Added error and close event handlers for proactive disconnect detection
  - All IMAP operations now use `ensureConnected()` before execution

### Added
- **Test account without re-entering password** (Issue #4)
  - New MCP tool: `imap_test_account` - validates stored account connectivity
  - New API endpoint: `POST /api/accounts/:id/test` - test existing account connection
  - Returns: success status, folder list, INBOX message count

- **Bulk delete functionality** (Issue #5 Enhancement 1)
  - New MCP tool: `imap_bulk_delete` - delete multiple emails by UID array
  - New MCP tool: `imap_bulk_delete_by_search` - delete emails matching search criteria
  - Features:
    - Chunked processing (configurable, default 50 per batch)
    - Auto-reconnection between chunks
    - Dry-run mode for preview
    - Progress tracking

- **Spam domain checking** (Issue #5 Enhancement 2)
  - New service: `SpamService` with 50+ known spam/disposable email domains
  - New MCP tools:
    - `imap_check_spam` - analyze emails for spam domains
    - `imap_delete_spam` - delete spam with confidence filtering
    - `imap_domain_stats` - sender domain statistics
    - `imap_add_spam_domain` / `imap_remove_spam_domain` - manage custom spam list
    - `imap_add_whitelist_domain` - whitelist trusted domains
    - `imap_list_spam_domains` - list all known spam domains
    - `imap_delete_by_domain` - delete all emails from a specific domain
  - Suspicious pattern detection (random long domains, phishing patterns)
  - Optional IPQualityScore API integration (via `IPQUALITYSCORE_API_KEY` env var)

- **Test suite** (74 tests)
  - Unit tests for `SpamService` (24 tests)
  - Unit tests for `AccountManager` (18 tests)
  - Unit tests for `ImapService` (17 tests)
  - Integration tests for tools and providers (15 tests)
  - Vitest configuration with coverage reporting

- **CI/CD Pipeline**
  - GitHub Actions workflow for self-hosted runners
  - Multi-version Node.js testing (18.x, 20.x, 22.x)
  - Automated security auditing
  - Build verification
  - Coverage reporting

### Changed
- Migrated IMAP library from `node-imap` to `imapflow`
- Switched build system from `tsc` to `esbuild` for faster builds
- Added new npm scripts: `test`, `test:watch`, `test:coverage`, `lint`

### Dependencies
- Added: `imapflow@^1.2.1`
- Added (dev): `vitest@^4.0.16`, `@vitest/coverage-v8@^4.0.16`, `esbuild@^0.27.2`
- Removed: `node-imap`, `@types/node-imap`
- Updated: `@modelcontextprotocol/sdk@^1.25.1`, `body-parser@^2.2.0`, `mailparser@^3.7.4`

## [1.0.0] - 2024-11-04

### Added
- Initial release
- IMAP email integration with Claude via MCP
- Account management (add, remove, list accounts)
- Email operations (search, read, delete, mark as read/unread)
- Folder operations (list, select folders)
- SMTP support for sending emails
- Web UI for account setup
- Email provider auto-detection (Gmail, Outlook, Yahoo, etc.)
