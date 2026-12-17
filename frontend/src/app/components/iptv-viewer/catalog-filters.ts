import { ChannelEpgTimelineDto } from '../../models/iptv-channel.model';
import { IptvStation } from '../../services/native-media.service';

/** Station-browser filters (all optional; empty string = no filter). */
export interface CatalogFilterState {
  query?: string;
  category?: string;
  language?: string;
  epgOnly?: boolean;
  epgStationIds?: ReadonlySet<string>;
}

export interface CatalogFacetOption {
  value: string;
  label: string;
  count: number;
}

/** True when any station-browser filter is active. */
export function hasCatalogFilters(filters: CatalogFilterState): boolean {
  return !!(
    (filters.query ?? '').trim() ||
    (filters.category ?? '').trim() ||
    (filters.language ?? '').trim() ||
    filters.epgOnly
  );
}

/**
 * Keep only catalog stations matching the search/category/language filters.
 *
 * Rows carry no categories/languages themselves — they are resolved through
 * the loaded station map, which is also what the browser renders rows from.
 * Filtering is local: a country list is at most a few thousand rows.
 */
export function filterCatalogStations(
  rows: readonly ChannelEpgTimelineDto[],
  stationsById: ReadonlyMap<string, IptvStation>,
  filters: CatalogFilterState,
): ChannelEpgTimelineDto[] {
  if (!hasCatalogFilters(filters)) {
    return [...rows];
  }
  const query = (filters.query ?? '').trim().toLowerCase();
  const category = (filters.category ?? '').trim().toLowerCase();
  const language = (filters.language ?? '').trim().toLowerCase();
  return rows.filter((row) => {
    const station = stationsById.get(String(row.stationId ?? '').trim());
    if (!station) {
      return false;
    }
    if (filters.epgOnly && filters.epgStationIds && !filters.epgStationIds.has(station.id)) {
      return false;
    }
    const categories = (station.categories ?? []).map((c) => c.toLowerCase());
    if (category && !categories.includes(category)) {
      return false;
    }
    if (language && !(station.languages ?? []).some((l) => l.toLowerCase() === language)) {
      return false;
    }
    if (query) {
      const haystack = [station.name, ...categories].join(' ').toLowerCase();
      if (!haystack.includes(query)) {
        return false;
      }
    }
    return true;
  });
}

/** "movies" → "Movies", "public_access" → "Public Access". */
export function catalogCategoryLabel(raw: string): string {
  return raw
    .trim()
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** Category chips/options for the loaded country, most common first. */
export function catalogCategoryFacets(
  stations: readonly IptvStation[],
): CatalogFacetOption[] {
  const counts = new Map<string, number>();
  for (const station of stations) {
    const seen = new Set<string>();
    for (const raw of station.categories ?? []) {
      const key = raw.trim().toLowerCase();
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, label: catalogCategoryLabel(value), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** Language options for the loaded country, most common first. */
export function catalogLanguageFacets(
  stations: readonly IptvStation[],
  label: (code: string) => string = (code) => code,
): CatalogFacetOption[] {
  const counts = new Map<string, number>();
  for (const station of stations) {
    const seen = new Set<string>();
    for (const raw of station.languages ?? []) {
      const key = raw.trim().toLowerCase();
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, label: label(value), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}
