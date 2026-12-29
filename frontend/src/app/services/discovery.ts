import type { Entry } from './library-catalog';
import { showKey } from './recording-title.util';

export function fold(value: string): string {
  return (value ?? '').normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// One insertion, deletion, substitution or adjacent transposition. Never
// fuzz numbers or short words such as station call signs and episode IDs.
function near(a: string, b: string): boolean {
  if (a.length < 5 || Math.abs(a.length-b.length)>1 || /\d/.test(a+b)) return false;
  let i = 0;
  while (i<a.length && a[i]===b[i]) i++;
  if (a.length!==b.length) return a.length>b.length
    ? a.slice(i+1)===b.slice(i) : a.slice(i)===b.slice(i+1);
  return a.slice(i+1)===b.slice(i+1) ||
    (a[i]===b[i+1] && a[i+1]===b[i] && a.slice(i+2)===b.slice(i+2));
}

export function indexText(title:string, fields:string[], description='') {
  const name = fold(title);
  const tags = fold(fields.join(' '));
  return {name, tags, words:(name+' '+tags).split(' '), description:fold(description)};
}

export function matcher(query:string) {
  const term = fold(query);
  const tokens = [...new Set(term.split(' ').filter(Boolean))];
  return (doc:ReturnType<typeof indexText>):number => {
    if (!term) return query.trim() ? 0 : 1;
    if (doc.name===term) return 120;
    if (doc.name.startsWith(term)) return 110;
    if (doc.name.includes(term)) return 100;
    let score = 0;
    for (const token of tokens) {
      if (doc.name.includes(token)) score+=85;
      else if (doc.tags.includes(token)) score+=70;
      else if (token.length>=3 && (' '+doc.description).includes(' '+token)) score+=30;
      else if (doc.words.some(word=>near(token,word))) score+=20;
      else return 0;
    }
    return score/tokens.length;
  };
}

export function interpret(query:string) {
  let text = query.trim();
  const max = text.match(/\bunder\s+(\d{1,3})\s*(?:min(?:ute)?s?)\b/i);
  const unwatched = /\b(?:unwatched|i haven['’]?t watched)\b/i.test(text);
  const movie = /\b(?:movies|films)\b/i.test(text);
  if (max) text=text.replace(max[0],'');
  if (unwatched || max || movie) text=text.replace(/^show me\s+/i,'')
    .replace(/\b(?:unwatched|i haven['’]?t watched|movies|films)\b/gi,' ').replace(/\s+/g,' ').trim();
  return {text, movie, unwatched, seconds:max ? Number(max[1])*60 : null};
}

export interface Interest { item:Entry; weight:number; saved:boolean }
export function affinity(candidate: Pick<Entry,'title'|'genres'|'cast'|'subtitle'>, interests:Interest[]) {
  let score = 0, strongest = 0, reason = '';
  for (const {item,weight,saved} of interests) {
    const genre = item.genres?.find(g=>candidate.genres?.some(c=>fold(c)===fold(g)));
    const actor = item.cast?.find(c=>candidate.cast?.includes(c));
    const channel = item.subtitle && item.subtitle===candidate.subtitle && item.subtitle!=='DVR';
    const same = showKey(item.title)===showKey(candidate.title);
    const points = weight * (same ? 10 : (genre ? 4 : 0)+(actor ? 5 : 0)+(channel ? 1 : 0));
    score+=points;
    if (points>strongest) {
      strongest=points;
      reason = same ? (saved ? 'From your watchlist' : 'Another episode') :
        actor ? 'Also starring '+actor : genre ? genre+' · Like '+item.title : 'More from '+item.subtitle;
    }
  }
  return {score,reason};
}
