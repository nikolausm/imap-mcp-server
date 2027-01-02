/** Special-use roles a mailbox can carry: RFC 6154, plus Gmail's \Important. */
const SYSTEM_ROLES = new Set([
  '\\all', '\\archive', '\\drafts', '\\flagged', '\\important', '\\junk', '\\sent', '\\trash',
]);

/**
 * The system roles of a folder, lower-cased, taken from imapflow's
 * `specialUse` and from the LIST flags. Both are needed: some servers put the
 * role among the flags without imapflow setting `specialUse`.
 */
export function systemRolesOf(specialUse: string | undefined, flags: Iterable<string> | undefined): string[] {
  const roles = new Set([specialUse ?? '', ...(flags ?? [])].map(f => f.toLowerCase()));
  return [...roles].filter(r => SYSTEM_ROLES.has(r));
}

/** "\all" → "\All", for messages. */
export function roleName(role: string): string {
  return `\\${role.charAt(1).toUpperCase()}${role.slice(2)}`;
}
