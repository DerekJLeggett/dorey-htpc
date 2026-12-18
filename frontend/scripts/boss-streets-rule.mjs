/**
 * The boss boxes: the one shared rule that is data rather than a number.
 *
 * Two checks enforce it — the public build's `check-room-rules.mjs`, which has
 * no Rust tree to compare against, and TheDorey's `check-room-parity.mjs`,
 * which compares both rooms. They read the same file, so they validate it with
 * this one function: two copies of "a box is valid" would be the drift the
 * checks exist to catch.
 */

export const KNOWN_BOSSES = new Set(['phoenix', 'godzilla', 'kong']);

/**
 * Every problem with a parsed box list, or none.
 *
 * The order matters to `bossOfRoute`: it takes the first box a street falls in,
 * so two boxes over one street make the later city's monster unreachable.
 */
export function bossBoxProblems(streets) {
  const problems = [];

  if (!Array.isArray(streets) || streets.length < 3) {
    problems.push('boss-streets.json should list at least the three cities it knows');
    return problems;
  }

  for (const street of streets) {
    if (!KNOWN_BOSSES.has(street.boss)) {
      problems.push(`boss-streets.json names a foe no room can run: ${street.boss}`);
    }
    if (!(street.minLat <= street.maxLat) || !(street.minLon <= street.maxLon)) {
      problems.push(`boss-streets.json has an inverted box for ${street.boss}`);
    }
  }

  for (let i = 0; i < streets.length; i += 1) {
    for (let j = i + 1; j < streets.length; j += 1) {
      const a = streets[i];
      const b = streets[j];
      if (
        a.minLat < b.maxLat &&
        b.minLat < a.maxLat &&
        a.minLon < b.maxLon &&
        b.minLon < a.maxLon
      ) {
        problems.push(`boss-streets.json lets ${a.boss} and ${b.boss} claim the same street`);
      }
    }
  }

  return problems;
}
