/**
 * What is still waiting for a first analysis, priced at a rate the box has
 * actually held.
 *
 * "40 waiting" says nothing about whether that is an hour or a week, and the
 * rate is the only thing that turns a queue into a duration. Two rates exist,
 * and they answer different questions: `perHour` is the last 24 h, which can be
 * one catch-up BURST after the model came back (or a night of quiet), and
 * `weekPerHour` is what the machine has sustained. Promising the burst is how
 * an estimate reads "8 h" for a week of work, so the sentence uses the SLOWER
 * of the two and says which one it used.
 *
 * A queue with no rate at all is the opposite failure from a stalled one: the
 * backlog is real and nothing is coming off it, so the honest answer is that
 * there is no estimate rather than a flattering one.
 *
 * Shared by About and the entities page — one sentence for one number, because
 * the same figure reading differently on two pages is how a person stops
 * believing both.
 */
export function analysisBacklogSentence(
  backlog: number,
  perHour: number,
  weekPerHour = 0,
): string | null {
  if (!(backlog > 0)) {
    // A drained queue says nothing at all: the growth lines already speak.
    return null;
  }
  const sources = `${backlog.toLocaleString()} source${backlog === 1 ? '' : 's'}`;
  const day = perHour > 0 ? perHour : 0;
  const week = weekPerHour > 0 ? weekPerHour : 0;
  // The slower of the two, and the week's figure wins a tie: it is the only
  // evidence of what this machine sustains rather than what it managed once.
  const slowerIsWeek = week > 0 && (day <= 0 || week < day);
  const rate = slowerIsWeek ? week : day;
  if (!(rate > 0)) {
    return `Backlog: ${sources} waiting, and nothing has finished in the last 24 h — no estimate until the model answers.`;
  }
  const hours = backlog / rate;
  const span =
    hours < 1
      ? 'under an hour'
      : hours < 48
        ? `about ${Math.round(hours)} h`
        : `about ${Math.round(hours / 24)} days`;
  const pace = slowerIsWeek ? `this week's pace of ${week.toFixed(1)}/h` : 'the current rate';
  return `Backlog: ${sources} waiting — ${span} at ${pace}.`;
}

/**
 * The same queue with the index's SILENCE attached — the line a page puts under
 * its heading so a page that looks thin says whether that is a quiet week or an
 * index nobody is turning.
 *
 * Six hours is `entities::STARVE_MS`, the shell's own definition of a starved
 * index (the one the bell uses). Keeping the rule here is the only reason the
 * home page, the entity index and the bell can agree about the same silence
 * instead of each deciding how long "nothing" may last.
 */
export function analysisQueueLine(
  backlog: number,
  perHour: number,
  weekPerHour: number,
  lastDoneMs: number,
  now = Date.now(),
): string | null {
  const sentence = analysisBacklogSentence(backlog, perHour, weekPerHour);
  if (!sentence) {
    return null;
  }
  const quiet = lastDoneMs > 0 ? Math.floor((now - lastDoneMs) / 3_600_000) : 0;
  return quiet >= 6 ? `${sentence} — nothing analysed for ${quiet} h.` : sentence;
}
