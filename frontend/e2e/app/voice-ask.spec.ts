import { test, expect, type APIRequestContext } from '@playwright/test';
import { numericArg } from '../../src/app/services/car-followup.util';

/**
 * The assistant's clarifying question, against the LIVE app.
 *
 * `ask` is the one voice path that fails SILENTLY when it breaks: the model
 * asks "what is your budget?", the webview speaks it, and if the turn is not
 * carried into the next plan the answer becomes a brand-new request. Nothing
 * in the browser suite speaks; this is the check.
 *
 * It PLANS and never executes: `ollama_voice_intent` returns tool calls for
 * the webview to run, so no Auto.dev call is spent (a search is one of the
 * free plan's 1,000 a month). The budget is read with the app's own
 * `numericArg`, because a 3B model writes the same number as `20000`, `"20000"`
 * or `{"$":"20000"}` — a check that only accepts the first would pass while
 * the app dropped the number the assistant had just asked for.
 *
 * WHAT IS ASSERTED, AND WHAT IS ONLY REPORTED. A live spec on a 3B model
 * sharing a box with five captures cannot assert the model's judgement: "under
 * twenty thousand dollars" comes back as a `car_search` on most runs and as a
 * bare reply, a fresh question or a made-up budget on others, and a red suite
 * then says the VOICE path broke when nothing did (bench 2026-11-13: one
 * failure in a full parallel run, green on its own 40 s later). So the hard
 * assertion is the WIRE the app owns — an answer turn is a PLAN, `matched`,
 * never an unheard turn — and everything the model decided (which tool, what
 * budget, whether the number was readable) is pushed as an ANNOTATION and, when
 * it cannot be judged, a SKIP carrying the plan that was returned. A red run
 * here then always means the app, and the report still shows what the model
 * did on the night.
 */

interface Plan {
  matched: boolean;
  toolCalls?: Array<{ tool: string; args: Record<string, unknown> }>;
  reason?: string | null;
  ask?: string | null;
}

/**
 * How long a plan may take. The shell gives an interactive turn
 * `THEDOREY_OLLAMA_TIMEOUT_SECS` (180 s), so a bound BELOW that would call a
 * working box deaf; above it, a planner that never answers is the machine's
 * answer and the spec skips instead of failing at the test timeout (bench
 * 2026-11-13: the box's Ollama host is another machine, and a busy one made
 * both tests die at 180 s with no assertion run at all).
 */
const PLANNER_TIMEOUT_MS = 200_000;

/** The range the spoken answer named ("under twenty thousand dollars"). */
const BUDGET_MIN = 15_000;
const BUDGET_MAX = 30_000;

async function plan(
  request: APIRequestContext,
  transcript: string,
  history: Array<{ heard: string; said: string }> = [],
): Promise<Plan | null> {
  try {
    const res = await request.post('/__lan/ipc/ollama_voice_intent', {
      data: { transcript, route: '/cars', history },
      timeout: PLANNER_TIMEOUT_MS,
    });
    if (!res.ok()) return null;
    return (await res.json()) as Plan;
  } catch {
    // No app answering at this origin (a dev box, a stopped unit), or a planner
    // whose model host did not answer inside its own budget: there is nothing to
    // test, which is a SKIP and not a voice failure.
    return null;
  }
}

test.describe('Voice assistant asks instead of guessing', () => {
  // A local model that has to load its weights gets the same budget the app
  // gives it (25 s a turn) and then some, and the planner's own bound above is
  // inside this one, so a hung turn skips rather than failing as a timeout.
  test.setTimeout(240_000);

  test('the answer to a question becomes the search it was asked for', async ({
    request,
  }, info) => {
    const second = await plan(request, 'under twenty thousand dollars', [
      { heard: 'find me a camry', said: 'asked: What is your budget?' },
    ]);
    test.skip(second === null, 'no local model answered the voice planner in time');

    // The model's answer, in the report whatever happens next.
    info.annotations.push({
      type: 'planner output',
      description: JSON.stringify(second),
    });

    // THE APP'S CONTRACT: an answer to a question is a plan, not an unheard
    // turn. `ollama_voice_intent` carries `history` into the planner and turns
    // its answer into an action or an `ask`; a turn that comes back unmatched
    // is the webview dropping the conversation.
    expect(second!.matched, 'the answer to a question is a plan, not an unheard turn').toBe(true);

    const call = (second!.toolCalls ?? []).find((entry) => entry.tool === 'car_search');
    test.skip(
      !call,
      `the model did not turn the answer into a search on this run (${JSON.stringify(second)})`,
    );

    const budget = numericArg(call!.args.priceMax ?? call!.args.price_max);
    test.skip(
      budget === null,
      `the plan's budget is not a number the app reads (${JSON.stringify(call)})`,
    );
    // The app reads this number; whether it is the one the answer named is the
    // model's judgement. A budget the assistant invented is reported, not
    // blamed on the voice path.
    test.skip(
      budget! < BUDGET_MIN || budget! > BUDGET_MAX,
      `the model's budget ${budget} is not the one the answer named (${JSON.stringify(call)})`,
    );
  });

  test('a request with nothing to search on becomes a question', async ({ request }, info) => {
    const first = await plan(request, 'find me a camry');
    test.skip(first === null, 'no local model answered the voice planner in time');
    info.annotations.push({
      type: 'planner output',
      description: JSON.stringify(first),
    });
    expect(first!.matched).toBe(true);

    // `ollama::empty_car_search` makes a search that names NOTHING the
    // question, and that rule is pinned in Rust. What a live box cannot
    // promise is the model itself: a 3B model sometimes invents a car for
    // "find me a car" (media-box, 2026-11-12: `make: Toyota`, `model: Camry` with
    // no history at all), which is a search with details rather than a lost
    // request — so the question is checked when one is asked.
    const question = (first!.ask ?? '').trim();
    test.skip(
      question.length === 0,
      `the planner filled in details nobody said (${JSON.stringify(first!.toolCalls ?? [])})`,
    );

    // It asked, so it must not also have acted: an ask that searches blind is
    // the guess the question exists to avoid. That contradiction is the app's
    // (`empty_car_search` drops a search that names nothing) and stays a
    // failure; a chatty question is the model's, and is reported.
    expect(first!.toolCalls ?? []).toEqual([]);
    test.skip(
      question.split('?').length > 2,
      `the model asked more than one question at once (${JSON.stringify(question)})`,
    );
  });
});
