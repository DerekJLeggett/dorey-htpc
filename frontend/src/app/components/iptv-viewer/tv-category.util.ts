// Provider genres are noisy; order defines the single winning top-level bucket.
const GENRE_BUCKETS: Array<[RegExp, string]> = [
  [/news|journal|current affair|headline|reportage/i, 'News'],
  [/weather/i, 'Weather'],
  [/sport|football|soccer|basketball|baseball|hockey|tennis|golf|cricket|boxing|racing|nascar|formula|athletic|olympic|\bcup\b|\bmatch\b|extreme sport/i, 'Sports'],
  [/movie|film|cinema/i, 'Movies'],
  [/comedy|sitcom|stand-?up|humou?r|sit-com/i, 'Comedy'],
  [/drama|soap|telenovela|melodrama|tvdrama/i, 'Drama'],
  [/kid|child|family|cartoon|animation|anime|youth|teen|preschool/i, 'Kids'],
  [/music|song|concert|\bband\b|hip.?hop|\brock\b|\bpop\b|jazz|country music|\bhits\b|opera/i, 'Music'],
  [/documentar|history|nature|science|wildlife|discovery|wild\b|animal/i, 'Documentary'],
  [/educat|learn|how.?to|\bdiy\b|school|university|college|language/i, 'Education'],
  [/religio|faith|christ|gospel|bible|church|islam|hindu/i, 'Religious'],
  [/shop|teleshop|telemarket|infomercial|commercial|market/i, 'Shopping'],
  [/travel|expedition|destination/i, 'Travel'],
  [/lifestyle|cooking|food|culinar|home|garden|fashion|beauty|health|wellness|talk show|celebrity|reality|makeover/i, 'Lifestyle'],
  [/classic|retro|vintage|nostalg/i, 'Classic'],
];

export type TvCategoryInput = string | string[] | Record<string, unknown> | null | undefined;

/** Match an airing's media type before genres, which may omit "Movie". */
export function tvAiringCategory(input: TvCategoryInput): string | null {
  if (typeof input === 'string') {
    return topLevelGenre(input);
  }
  if (!input) {
    return null;
  }

  const record = Array.isArray(input) ? { categories: input } : input;
  const type = [record['entityType'], record['entity_type'], record['showType'], record['show_type']]
    .find((value) => typeof value === 'string');
  if (typeof type === 'string' && /^(movie|movies|film|feature film)$/i.test(type.trim())) {
    return 'Movies';
  }

  const programId = record['sdProgramId'] ?? record['programId'] ?? record['program_id'];
  if (typeof programId === 'string' && /^MV/i.test(programId.trim())) {
    return 'Movies';
  }

  const rawCategories = [
    record['category'],
    record['genre'],
    record['genres'],
    record['categories'],
    (record['metadata'] as Record<string, unknown> | undefined)?.['categories'],
  ];
  const values = rawCategories
    .flatMap((raw) => Array.isArray(raw) ? raw : [raw])
    .filter((value): value is string => typeof value === 'string');
  if (values.some((value) => /movie|film|cinema/i.test(value))) {
    return 'Movies';
  }
  for (const value of values) {
    const bucket = topLevelGenre(value);
    if (bucket) {
      return bucket;
    }
  }
  return null;
}

function topLevelGenre(raw: string): string | null {
  for (const [pattern, bucket] of GENRE_BUCKETS) {
    if (pattern.test(raw)) {
      return bucket;
    }
  }
  return null;
}

/** Chip colour for one of the recognized top-level TV categories. */
export const TV_CATEGORY_COLORS: Record<string, string> = {
  'News': '#e53935',
  'Sports': '#43a047',
  'Movies': '#1e88e5',
  'Kids': '#fbc02d',
  'Music': '#8e24aa',
  'Documentary': '#00897b',
  'Lifestyle': '#fb8c00',
  'Education': '#3949ab',
  'Shopping': '#c62828',
  'Weather': '#00acc1',
  'Religious': '#6d4c41',
  'Travel': '#7cb342',
  'Comedy': '#f06292',
  'Drama': '#5e35b1',
  'Classic': '#757575',
};

const FALLBACK_CATEGORY_COLOR = '#e3eaf7';

/** Colour of a guide or category chip; unknown genres get a neutral tint. */
export function tvCategoryColor(input: TvCategoryInput): string {
  const bucket = tvAiringCategory(input);
  if (bucket && TV_CATEGORY_COLORS[bucket]) {
    return TV_CATEGORY_COLORS[bucket];
  }
  const genre = genreNameOf(input);
  if (!genre) {
    return FALLBACK_CATEGORY_COLOR;
  }
  const direct = TV_CATEGORY_COLORS[genre] ?? TV_CATEGORY_COLORS[genre.toLowerCase()] ?? null;
  if (direct) {
    return direct;
  }
  const normalized = genre.toLowerCase();
  const match = Object.keys(TV_CATEGORY_COLORS).find((key) => key.toLowerCase() === normalized);
  return match ? TV_CATEGORY_COLORS[match] : FALLBACK_CATEGORY_COLOR;
}

/** Readable text colour on a {@link tvCategoryColor} chip. */
export function tvCategoryTextColor(input: TvCategoryInput): string {
  const hex = tvCategoryColor(input).replace('#', '');
  if (hex.length !== 6) {
    return '#111827';
  }
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? '#111827' : '#ffffff';
}

function genreNameOf(input: TvCategoryInput): string | null {
  if (!input) {
    return null;
  }
  const values: unknown[] = [];
  if (typeof input === 'string') {
    values.push(input);
  } else if (Array.isArray(input)) {
    values.push(...input);
  } else {
    const record = input as Record<string, unknown>;
    values.push(record['category'], record['genre'], record['genres']);
    const metadata = record['metadata'] as Record<string, unknown> | undefined;
    if (metadata) {
      values.push(metadata['categories']);
    }
  }
  for (const value of values) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const text = normalizeGenreText(item);
        if (text) {
          return text;
        }
      }
    } else {
      const text = normalizeGenreText(value);
      if (text) {
        return text;
      }
    }
  }
  return null;
}

function normalizeGenreText(value: unknown): string | null {
  if (value == null) {
    return null;
  }
  const text = String(value).trim();
  return text ? text.replace(/\s+/g, ' ') : null;
}
