import { describe, it, expect } from 'vitest';
import { roleName, systemRolesOf } from '../src/utils/folder-roles.js';

describe('systemRolesOf', () => {
  it.each(['\\All', '\\Archive', '\\Drafts', '\\Flagged', '\\Important', '\\Junk', '\\Sent', '\\Trash'])(
    'recognises %s from specialUse and from the LIST flags, in any case',
    role => {
      const expected = [role.toLowerCase()];
      expect(systemRolesOf(role, undefined)).toEqual(expected);
      expect(systemRolesOf(undefined, new Set(['\\HasNoChildren', role]))).toEqual(expected);
      expect(systemRolesOf(undefined, [role.toUpperCase()])).toEqual(expected);
      expect(systemRolesOf(role, [role])).toEqual(expected);
      expect(roleName(expected[0])).toBe(role);
    },
  );

  it('ignores \\Inbox and ordinary flags', () => {
    expect(systemRolesOf('\\Inbox', ['\\HasChildren', '\\Noselect', '\\Subscribed'])).toEqual([]);
    expect(systemRolesOf(undefined, undefined)).toEqual([]);
  });
});
