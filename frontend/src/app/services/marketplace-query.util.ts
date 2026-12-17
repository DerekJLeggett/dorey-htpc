import { CarQuery } from '../models/car-shopper.model';

/**
 * The words to hand Facebook Marketplace for one watch.
 *
 * Deliberately NOT the shell's sentence ("2020+ under $30,000 within 200 mi of
 * 85345 truck 4wd automatic…"): Marketplace search matches listing titles and
 * descriptions, so a price, a radius and a year range are words no seller ever
 * typed. What a seller DOES type is the car — make, model, trim, body style,
 * drive and fuel — so those are what travel. A watch carrying none of them (a
 * bare "anything under $20,000" list) falls back to the watch's own label, and
 * an unlabelled one to nothing, which the URL treats as the marketplace front
 * page rather than a search for an empty string.
 */
export function marketplaceQueryFor(watch: {
  label?: string | null;
  query?: CarQuery | null;
}): string {
  const query = watch.query ?? {};
  const parts = [
    query.make,
    query.model,
    query.trim,
    query.bodyStyle,
    query.drivetrain,
    query.fuel,
  ]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part.length > 0);
  // A trim that repeats the model ("F-250 Lariat" on a model called "F-250") is
  // one word of search, not two.
  const unique: string[] = [];
  for (const part of parts) {
    if (!unique.some((seen) => seen.toLowerCase() === part.toLowerCase())) unique.push(part);
  }
  if (unique.length > 0) return unique.join(' ');
  return (watch.label ?? '').trim();
}

/** The address the hand-off opens. There is no import to build: no app may read
 *  Marketplace listings, so the browser that CAN is where a search belongs. */
export function marketplaceUrlFor(words: string): string {
  const trimmed = words.trim();
  return trimmed
    ? `https://www.facebook.com/marketplace/search/?query=${encodeURIComponent(trimmed)}`
    : 'https://www.facebook.com/marketplace/';
}
