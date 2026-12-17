/**
 * Wake-phrase matching for the on-box voice assistant.
 *
 * There is no keyword-spotter model on this box, so the wake word is
 * recognised in the TRANSCRIPT: the VAD cuts speech into utterances, the
 * resident whisper worker transcribes them, and this matcher decides whether
 * the utterance was addressed to the assistant. Matching on the transcript
 * (rather than on audio) is also why the phrases tolerate the ways whisper
 * actually writes "Dorey" — "Dory", "Dori", "Dorrie" are all real outputs,
 * and demanding one spelling would make the wake word unreliable.
 *
 * Everything here is pure so the phrase rules stay testable without a mic.
 */

const WAKE_PHRASES = [
  'hey there dorey',
  'hey there dory',
  'hey dorey',
  'hey dory',
  'hey dori',
  'hey dorrie',
  'hey doree',
  'hey dorsey',
  'okay dorey',
  'okay dory',
  'ok dorey',
  'ok dory',
  'hi dorey',
  'hi dory',
  'yo dorey',
  'yo dory',
];

const SLEEP_PHRASES = [
  'go to sleep',
  'go back to sleep',
  'stop listening',
  'goodbye dorey',
  'goodbye dory',
  'sleep dorey',
  'that will be all',
];

export interface WakeMatch {
  /** The utterance was addressed to the assistant. */
  woken: boolean;
  /** Everything after the wake phrase ("hey dorey, play jazz" → "play jazz"). */
  rest: string;
}

/** Lower-case, strip punctuation, collapse whitespace. */
export function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Split an utterance into "was this the assistant?" and the command that
 * followed. The phrase must start on a word boundary, so "they dory" or
 * "obey doris" cannot wake the assistant by accident.
 */
export function stripWakePhrase(text: string): WakeMatch {
  const normalized = normalizeSpeech(text);
  if (!normalized) {
    return { woken: false, rest: '' };
  }
  // Longest first: "hey there dorey" must win over "hey dorey".
  const phrases = [...WAKE_PHRASES].sort((a, b) => b.length - a.length);
  for (const phrase of phrases) {
    const index = normalized.indexOf(phrase);
    if (index === -1) {
      continue;
    }
    if (index > 0 && normalized[index - 1] !== ' ') {
      continue;
    }
    const rest = normalized.slice(index + phrase.length).trim();
    return { woken: true, rest: rest.replace(/^[,.\s]+/, '') };
  }
  return { woken: false, rest: '' };
}

/** "go to sleep", "stop listening", "goodbye dorey" — end the awake window. */
/**
 * What the assistant says when it hears its name and nothing else.
 *
 * A bare "Yes?" gives no sign of WHO is being answered, and on a box that a
 * household shares that is the wrong pronoun to be vague about. The name is
 * optional on purpose: a LAN tab with no profile loaded, or a shell that has
 * not answered yet, gets the second sentence rather than an invented name.
 */
export function wakeGreeting(name?: string | null): string {
  const who = (name ?? '').trim();
  return who ? `Yes ${who}, how can I help you?` : 'Yes, how can I help you?';
}

export function isSleepPhrase(text: string): boolean {
  const normalized = normalizeSpeech(text);
  if (!normalized) {
    return false;
  }
  return SLEEP_PHRASES.some(
    (phrase) =>
      normalized === phrase ||
      normalized.startsWith(`${phrase} `) ||
      normalized.endsWith(` ${phrase}`),
  );
}
