// Pick the Person row that belongs to the logged-in account, by display name.
//
// Viewers (role VIEWER) may open the 人員 page, but they must only ever receive
// their own Person — never the roster, and never anyone else's lineUserId or
// notes. /api/congregations/data therefore runs the congregation's people
// through this helper for non-editors.
//
// Resolution order matches get_my_assignments (app/lib/mcp/scheduleTools.mjs):
// an exact name match first, then trimmed equality (an account display name may
// carry stray spaces). Anything other than exactly one match — no name, no
// match, or a duplicate name — yields zero people: guessing the wrong member
// would show a viewer somebody else's data.

export function pickSelfPerson(displayName, people = []) {
  const name = typeof displayName === 'string' ? displayName : '';
  const roster = Array.isArray(people) ? people : [];
  if (!name) return [];

  let matches = roster.filter((person) => person?.name === name);
  if (!matches.length && name.trim()) {
    matches = roster.filter((person) => typeof person?.name === 'string' && person.name.trim() === name.trim());
  }
  return matches.length === 1 ? [matches[0]] : [];
}
