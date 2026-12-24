import type { EpgEntry } from '../../models/epg-entry.model';

/** One cast row shown in the show-details modal. */
export interface CastMember {
  name: string;
  characterName?: string;
  personId?: string;
}

/** Normalize a cast value (array of names/objects, or a JSON string). */
export function parseCast(cast: any): CastMember[] {
  if (Array.isArray(cast)) {
    return cast
      .map((member) => {
        if (typeof member === 'string') {
          return { name: member };
        }
        if (member && typeof member === 'object') {
          return {
            name: String(member.name ?? '').trim(),
            characterName: member.characterName,
            personId: member.personId
          };
        }
        return null;
      })
      .filter((member): member is { name: string; characterName?: string; personId?: string } =>
        !!member && member.name.length > 0
      );
  }
  if (typeof cast === 'string') {
    try {
      const arr = JSON.parse(cast);
      if (Array.isArray(arr)) return parseCast(arr);
    } catch { }
  }
  return [];
}

export function hasCast(cast: any): boolean {
  return parseCast(cast).length > 0;
}

export function artworkImgSrc(img: string): string {
  if (!img) return '';
  if (
    img.startsWith('data:') ||
    img.startsWith('blob:') ||
    img.startsWith('http://') ||
    img.startsWith('https://') ||
    img.startsWith('/')
  ) {
    return img;
  }
  return '';
}

export function getShowMetadata(show: EpgEntry | null): Array<{ label: string; value: string }> {
  if (!show) {
    return [];
  }

  const metadata: Array<{ label: string; value: string | undefined }> = [
    { label: 'Episode', value: show.episodeTitle },
    { label: 'Season', value: show.seasonNum },
    { label: 'Episode #', value: show.episodeNum },
    { label: 'Category', value: show.category },
    { label: 'Rating', value: show.rating }
  ];

  return metadata.filter((item): item is { label: string; value: string } => !!item.value && item.value.trim().length > 0);
}

/**
 * Checks if castArr is a non-empty array of objects (with name property)
 */
export function isCastArrayValid(castArr: any): boolean {
  return Array.isArray(castArr) && castArr.length > 0 && typeof castArr[0] === 'object' && !!castArr[0].name;
}
/**
 * Pretty-print cast JSON for fallback display
 */
export function formatCast(cast: any): string {
  if (typeof cast === 'string') {
    try {
      const obj = JSON.parse(cast);
      return JSON.stringify(obj, null, 2);
    } catch (e) {
      return cast;
    }
  }
  return typeof cast === 'object' ? JSON.stringify(cast, null, 2) : String(cast);
}

/**
 * Pretty-print metadata JSON for display
 */
export function formatMetadata(metadata: any): string {
  let obj = metadata;
  if (typeof metadata === 'string') {
    try {
      obj = JSON.parse(metadata);
    } catch (e) {
      return metadata;
    }
  }
  return JSON.stringify(obj, null, 2);
}
