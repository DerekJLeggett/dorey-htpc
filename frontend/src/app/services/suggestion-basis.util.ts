/**
 * Why an airing is on the Auto-record queue, in the user's words.
 *
 * The shell's `basis` is the RULE that matched it (`series` / `show` /
 * `genre`), which has to read as a reason rather than a category — "series
 * rule" says why the app thought of it, "in your library" says the only thing
 * the rule knows, and a genre match is a title the library does NOT have. That
 * last one says so: the queue exists to offer something new, and a pill
 * reading "genre you watch" beside a show the user has never recorded read as
 * one more repeat. One helper for the library panel and the home card, so the
 * two never describe the same suggestion differently.
 */
export function suggestionBasisLabel(basis: string | null | undefined): string {
  switch ((basis ?? '').trim()) {
    case 'series':
      return 'series rule';
    case 'genre':
      return 'new — genre you watch';
    default:
      return 'in your library';
  }
}
