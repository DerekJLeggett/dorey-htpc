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
