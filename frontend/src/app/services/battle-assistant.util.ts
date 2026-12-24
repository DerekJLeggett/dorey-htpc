/**
 * The battle assistant's arithmetic, kept pure.
 *
 * The room already publishes everything the assistant needs: every player's
 * pose, the foe's row, every ball in flight, and the splats it remembers. What
 * a driver needs is not another radar picture but a sentence — who is where,
 * how high, what kind of contact it is, and what is about to hit them.
 *
 * This module turns those numbers into that sentence. It imports nothing, so
 * the wording and the geometry can be tested without a room, a browser or a
 * speech engine (the drive's tests load `.ts` directly).
 */

// Stable import point for callers; the implementation is split by feature.
export * from './battle-assistant.types';
export * from './battle-assistant.contacts';
export * from './battle-assistant.directions';
export * from './battle-assistant.threats';
