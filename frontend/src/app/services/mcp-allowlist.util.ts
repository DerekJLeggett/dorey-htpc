/**
 * The app's own MCP server grants a fixed list of tools, and the config that
 * USES it stores a snapshot of that list from the last press of "Use TheDorey's
 * own tools". A release that adds a tool therefore ships it to an install that
 * still withholds it — silently, until somebody updates the entry.
 *
 * This is the one rule that decides how many tools are missing, because two
 * pages ask: the MCP panel's hint and About's start-up line. A page that says
 * "up to date" while the other says "2 missing" is how a person stops believing
 * either of them.
 */

export interface McpAllowedList {
  id: string;
  allowedTools: string[];
}

/**
 * Tools this build offers that a stored entry does not grant yet.
 *
 * Empty when the server is absent, when it is up to date, or when it allows
 * `*` — a wildcard already covers whatever the next release adds, so a hint
 * about it would be noise that teaches people to ignore the hint.
 */
export function missingBuiltinTools(
  fresh: McpAllowedList | null | undefined,
  stored: McpAllowedList | null | undefined,
): string[] {
  if (!fresh || !stored || stored.id !== fresh.id) {
    return [];
  }
  if (stored.allowedTools.includes('*')) {
    return [];
  }
  const granted = new Set(stored.allowedTools);
  return fresh.allowedTools.filter((tool) => !granted.has(tool));
}
