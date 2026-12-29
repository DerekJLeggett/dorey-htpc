import { affinity, fold, indexText, interpret, matcher, type Interest } from '../../services/discovery';
import type { YoutubeHistory, YoutubeSub } from '../../models/youtube.model';
import { recordingEntry, classifyRecordings, type Entry, playableRecording } from '../../services/library-catalog';
import { HomeLayoutService, labels, rows, type Layout, type Section } from './home-layout.service';
import { recentListens } from '../../services/recent-listens.util';
import { imageDataUrl } from '../iptv-viewer/image-payload.util';
import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { NativeMediaService } from '../../services/native-media.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { ProfileService } from '../../services/profile.service';
import { ViewingService } from '../../services/viewing.service';
import { captureTitle, showKey } from '../../services/recording-title.util';
import type { LibraryRecordingRow, MusicTrack, AutoRecordSuggestion } from '../../services/native-media.types';
import type { PodcastAiEpisode } from '../../models/podcast-ai.model';
import type { UpcomingTitle } from '../../models/upcoming-guide.model';

interface Tile {
  id: string;
  title: string;
  subtitle: string;
  route: string;
  params: Record<string, string | number>;
  save?: boolean;
  programId?: string | null;
  art?: string | null;
  progress?: number;
  row?: LibraryRecordingRow;
  reason?: string;
}

type Programme = Tile & { end?: number; start?: number };

function recordingTile(row: LibraryRecordingRow): Tile {
  const title = captureTitle(row.title ?? '', row.channel);
  return { id: row.file_path, title, subtitle: row.channel?.replace(/_+/g, ' ') || 'DVR',
    route: '/iptv/recordings', params: { show: title }, save: true, row };
}

function upcoming(title: string, subtitle: string): Tile {
  return { id: showKey(title), title, subtitle, route: '/upcoming', params: { q: title }, save: true };
}

function distinct(items: Tile[], limit = 4): Tile[] {
  const seen = new Set<string>();
  const result: Tile[] = [];
  for (const item of items) {
    const key = showKey(item.title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
    if (result.length === limit) break;
  }
  return result;
}

@Component({
  selector: 'app-media-hub',
  standalone: true,
  imports: [RouterLink, DatePipe, ProxiedArtworkDirective],
  templateUrl: './media-hub.component.html',
  styleUrl: './media-hub.component.css',
})
export class MediaHubComponent {
  readonly captures = input.required<LibraryRecordingRow[]>();
  readonly tracks = input.required<MusicTrack[]>();
  readonly podcasts = signal<NonNullable<Awaited<ReturnType<NativeMediaService['podcastsList']>>>>([]);
  readonly episodes = input.required<PodcastAiEpisode[]>();
  readonly viewing = inject(ViewingService);
  private readonly media = inject(NativeMediaService);
  private readonly bridge = inject(NativeBridgeService);
  private readonly profiles = inject(ProfileService);
  readonly selection = signal<Tile | null>(null);
  readonly detail = computed(() => {
    const item = this.selection();
    if (!item) return null;
    const point = item.row && this.viewing.get(item.id);
    const at = Date.parse(item.row?.started_at ?? '');
    const playable = Number.isFinite(at) || !!item.params['play'];
    return { ...item, params: Number.isFinite(at) ? {...item.params, at} : item.params,
      action: point && !point.finished && point.seconds ? 'Resume' : playable ? 'Play' : 'Open',
      genres: this.categories(item).join(' · '),
      progress: point && !point.finished && point.duration ? 100 * point.seconds / point.duration : 0,
      episodes: item.row ? this.library().filter(t => t.id !== item.id && showKey(t.title) === showKey(item.title)) : [] };
  });

  readonly videos = input<YoutubeHistory | null>(null);
  readonly follows = input<YoutubeSub[] | null>(null);
  readonly metadata = signal(new Map<string, Entry>());
  readonly extra = signal<Tile[]>([]);
  readonly games = signal<Tile[]>([]);
  readonly query = signal('');
  readonly term = computed(() => showKey(this.query().trim()));
  readonly searching = signal(false);
  readonly searchFailed = signal(false);
  readonly upcoming = signal<UpcomingTitle[]>([]);
  readonly suggestions = signal<AutoRecordSuggestion[]>([]);
  readonly channels = signal<Programme[]>([]);
  readonly now = signal(Date.now());
  readonly alerts = signal(new Map<string, string>());
  readonly genres = signal(new Map<string, string[]>());
  readonly guideTitles = signal<UpcomingTitle[]>([]);
  readonly artwork = signal(new Map<string, string>());
  private readonly attempted = new Set<string>();
  private readonly queue: Tile[] = [];
  private running = false;
  private disposed = false;
  readonly key = showKey;

  readonly library = computed(() => this.captures()
    // Minime also indexes files while they are being written. A legacy row
    // without a verdict needs a positive duration before we offer playback.
    .filter(playableRecording)
    .map(recordingTile));
  readonly featureId = signal('');
  readonly synopsis = signal(new Map<string, string>());
  readonly features = computed(() => {
    const art = this.artwork();
    const items = distinct([...this.recent(), ...this.picks().items.filter(t => t.row)], 8)
      .filter(t => art.has(t.id));
    // Prioritise programme art over arbitrary frames, which may contain ads.
    const posters = items.filter(t => art.get(t.id)?.startsWith('data:image/'));
    return posters.length ? posters : items.slice(0, 4);
  });
  readonly featured = computed(() => {
    const items = this.features();
    const tile = items.find(t => t.id === this.featureId()) ?? items[0];
    if (!tile?.row) return null;
    const at = Date.parse(tile.row.started_at);
    const point = this.viewing.get(tile.id);
    const resume = !!point && !point.finished && point.seconds > 0;
    return { ...tile, resume, params: Number.isFinite(at) ? { ...tile.params, at } : tile.params,
      summary: this.synopsis().get(tile.id), genre: this.categories(tile).slice(0, 2).join(' · '),
      duration: this.runtime(tile.row.duration_seconds) };
  });

  runtime(seconds: number | null): string {
    if (!seconds || seconds < 1) return '';
    const minutes = Math.max(1, Math.floor(seconds / 60));
    if (minutes < 60) return minutes + ' min';
    return Math.floor(minutes / 60) + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '');
  }

  stepFeature(delta: number): void {
    const items = this.features();
    if (!items.length) return;
    const index = items.findIndex(t => t.id === this.featured()?.id);
    this.featureId.set(items[(index + delta + items.length) % items.length].id);
  }

  readonly recent = computed(() => distinct(this.library()));
  readonly history = computed(() => this.library().flatMap(tile => {
    const point = this.viewing.get(tile.id);
    if (!point) return [];
    const duration = point.duration || tile.row?.duration_seconds || 0;
    const finished = point.finished || (duration > 0 && duration - point.seconds <= 5);
    const remaining = Math.ceil((duration - point.seconds) / 60);
    const at = Date.parse(tile.row!.started_at);
    if (!Number.isFinite(at)) return [];
    return [{ ...tile, params: { ...tile.params, at }, finished, updated: point.updated,
      subtitle: finished ? 'Play again' : remaining > 0 ? remaining + ' min left' : 'Resume',
      progress: !finished && duration ? Math.min(100, point.seconds / duration * 100) : undefined }];
  }).sort((a, b) => b.updated - a.updated));

  readonly watchlist = computed(() => Array.from(this.viewing.saved(), ([key, title]) => {
    const recorded = this.library().find(t => showKey(t.title) === key);
    if (recorded) return { ...recorded, subtitle: 'Available in recordings' };
    const airing = this.suggestions().find(s => showKey(s.title) === key && s.at > this.now());
    return upcoming(title, this.alerts().get(key) ?? (airing ? 'Coming up · ' + airing.channel : 'Check guide'));
  }));

  readonly live = computed(() => this.channels().filter(c =>
    c.start && c.end && c.start <= this.now() && c.end > this.now()).slice(0, 4)
    .map(c => ({ ...c, subtitle: c.subtitle + ' · ' + Math.ceil((c.end! - this.now()) / 60000) + ' min left',
      progress: 100 * (this.now() - c.start!) / (c.end! - c.start!) })));

  // Rank playable recordings by this profile's viewing and saves. New profiles
  // get guide suggestions or library picks, explicitly labelled as such.
  private categories(tile: Tile): string[] {
    return this.metadata().get(tile.id)?.genres ?? this.genres().get(tile.id) ?? (tile.row?.genre ? [tile.row.genre] : []);
  }

  private readonly interests = computed(() => {
    const seeds = new Map<string, Interest>();
    const add = (t:Tile,weight:number,saved:boolean) => {
      if (!t.row) return;
      const key = showKey(t.title);
      const prior = seeds.get(key);
      if (prior) {
        prior.weight = Math.min(3,prior.weight+weight/3);
        prior.saved ||= saved;
      } else seeds.set(key,{item:this.metadata().get(t.id) ?? recordingEntry(t.row), weight, saved});
    };
    for (const t of this.history().slice(0,30)) {
      const days = Math.max(0,this.now()-t.updated)/86400000;
      add(t,(t.finished ? 2 : 1.4)/(1+days/45),false);
    }
    for (const t of this.watchlist()) add(t,1.6,true);
    return [...seeds.values()];
  });

  readonly picks = computed(() => {
    const metadata = this.metadata();
    const seeds = this.interests();
    const seen = new Set(this.history().map(t=>t.id));
    const recent = new Set(this.recent().map(t=>showKey(t.title)));
    const identity = (id:string) => {
      const entry = metadata.get(id);
      return entry?.episode ? showKey(entry.title+' '+entry.episode) : '';
    };
    const watched = new Set(this.history().map(t=>identity(t.id)).filter(Boolean));
    const known = new Set([...this.history(),...this.watchlist()].map(t=>showKey(t.title)));
    const savedTitles = this.viewing.saved();
    const ranked = this.library().flatMap(t=>{
      const item = metadata.get(t.id) ?? recordingEntry(t.row!);
      const familiar = known.has(showKey(t.title));
      if (seen.has(t.id) || watched.has(identity(t.id)) || (recent.has(showKey(t.title)) && (!familiar || savedTitles.has(showKey(t.title)))) ||
        (familiar && !item.episode)) return [];
      const {score,reason} = affinity(item,seeds);
      return [{score,tile:{...t,params:item.params,reason,subtitle:item.episode || t.subtitle}}];
    }).sort((a,b)=>b.score-a.score);
    const local = ranked.filter(r=>r.score>0).map(r=>r.tile);
    const upcomingPicks = this.guideTitles().flatMap(t=>{
      const next = t.airings.find(a=>a.startMs>this.now());
      if (!next || known.has(showKey(t.title)) || recent.has(showKey(t.title))) return [];
      const {score,reason} = affinity({...t,subtitle:next.channelName},seeds);
      if (!score) return [];
      const when = new Date(next.startMs).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
      return [{score,tile:{...upcoming(t.title,next.channelName+' · '+when),programId:t.programId,reason}}];
    }).sort((a,b)=>b.score-a.score).map(r=>r.tile);
    const guide = this.suggestions().filter(s=>s.at>this.now() && !s.booked && !known.has(showKey(s.title)))
      .map(s=>upcoming(s.title,'Coming up · '+s.channel));
    const name = this.profiles.activeProfile?.()?.name;
    const personal = local.length || upcomingPicks.length;
    return {label: personal ? (name && name!=='Default' ? 'For '+name : 'For you') : 'Library picks',
      items:distinct([...distinct(local,3),...upcomingPicks,...local,...ranked.map(r=>r.tile),...guide])};
  });

  readonly startingSoon = computed(() => {
    const now = this.now();
    const interests = this.interests();
    const saved = this.viewing.saved();
    const used = new Set(this.picks().items.map(t=>showKey(t.title)));
    const choices = this.guideTitles().flatMap(t=>{
      if (used.has(showKey(t.title))) return [];
      const airing = t.airings.find(a=>a.recordable && a.startMs>now && a.startMs<=now+3600000);
      if (!airing) return [];
      const rank = affinity({...t,subtitle:airing.channelName},interests);
      const onList = saved.has(showKey(t.title));
      if (!onList && !rank.score) return [];
      const minutes = Math.ceil((airing.startMs-now)/60000);
      return [{score:onList ? Infinity : rank.score, tile:{
        ...upcoming(t.title,airing.channelName+' · In '+minutes+' min'),
        programId:t.programId, reason:onList ? 'From your watchlist' : rank.reason
      }}];
    });
    return distinct(choices.sort((a,b)=>b.score-a.score).map(c=>c.tile));
  });

  readonly listening = computed(() => {
    const recent = recentListens(this.viewing.profile()).filter(r=>r.kind==='music');
    const artists = new Set(recent.map(r=>fold(r.label)).filter(Boolean));
    const heard = new Set(recent.map(r=>r.id));
    return distinct(this.tracks().filter(t=>!t.adTag && artists.has(fold(t.artist || '')) && !heard.has(t.id))
      .map(t=>({id:t.id,title:t.title,subtitle:t.artist,art:t.artworkUrl,route:'/music',params:{play:t.id}})));
  });

  readonly replay = computed(() => {
    const audio = recentListens(this.viewing.profile()).map((r): Tile & { updated: number } => ({
      id: r.kind + ':' + r.id, title: r.title, subtitle: r.label, updated: r.updated,
      route: r.kind === 'music' ? '/music' : r.kind === 'radio' ? '/radio' : '/podcasts/subscribed',
      params: r.kind === 'music' ? { play: r.id } : { q: r.kind === 'radio' ? r.title : r.label || r.title },
    }));
    return [...audio, ...this.history().filter(t => t.finished)].sort((a, b) => b.updated - a.updated).slice(0, 4);
  });

  readonly preferences = inject(HomeLayoutService);
  private readonly layout = this.preferences.layout;
  readonly labels = labels;
  readonly draft = signal<Layout>({ order: [...rows], hidden: [] });
  readonly sections = computed<Section[]>(() => ['feature', ...this.draft().order, 'streaming', 'overview']);
  private readonly editingProfile = signal(0);
  readonly profileChanged = computed(() => this.editingProfile() !== this.viewing.profile());
  private readonly openingLayout = signal<Layout | null>(null);
  readonly changedElsewhere = computed(() => this.openingLayout() !== this.layout());

  shown(id: Section): boolean {
    return !this.layout().hidden.includes(id);
  }

  editLayout(dialog: HTMLDialogElement): void {
    this.editingProfile.set(this.viewing.profile());
    this.openingLayout.set(this.layout());
    this.draft.set(this.layout());
    dialog.showModal();
  }

  toggleSection(id: Section): void {
    const { order, hidden } = this.draft();
    this.draft.set({ order, hidden: hidden.includes(id) ? hidden.filter(k => k !== id) : [...hidden, id] });
  }

  moveRow(index: number, step: number, button: HTMLButtonElement): void {
    const order = [...this.draft().order];
    const to = index + step;
    if (to < 0 || to >= order.length) return;
    [order[index], order[to]] = [order[to], order[index]];
    this.draft.set({ ...this.draft(), order });
    // Angular moves this row in the DOM. Chromium drops focus during the move.
    requestAnimationFrame(() => {
      if (button.closest('dialog[open]') && (document.activeElement === document.body || document.activeElement === button || document.activeElement === button.closest('dialog'))) {
        button.focus({ preventScroll: true });
        button.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  resetLayout(): void {
    this.draft.set({ order: [...rows], hidden: [] });
  }

  saveLayout(dialog: HTMLDialogElement): void {
    if (!this.profileChanged()) void this.preferences.save(this.draft());
    dialog.close();
  }

  readonly shelves = computed(() => {
    const content = {
      continue: { label: labels.continue, items: this.history().filter(t => !t.finished).slice(0, 8) },
      recent: { label: labels.recent, items: this.recent(), recent: true },
      watchlist: { label: labels.watchlist, items: this.watchlist() },
      live: { label: labels.live, items: this.live() },
      picks: this.picks(),
      played: { label: labels.played, items: this.replay() },
    };
    const shelves = this.layout().order.filter(id => this.shown(id) && content[id].items.length).map(id => content[id]);
    if (this.shown('picks')) {
      const extras = [];
      if (this.startingSoon().length) extras.push({label:'Starting soon',items:this.startingSoon()});
      if (this.listening().length) extras.push({label:'More from artists you play',items:this.listening()});
      const index = shelves.indexOf(content.picks);
      shelves.splice(index<0 ? shelves.length : index+1,0,...extras);
    }
    return shelves;
  });

  readonly scope = signal('All');
  readonly hintsOpen = signal(false);
  readonly recentQueries = signal<string[]>([]);
  readonly intent = computed(()=>interpret(this.query()));
  private readonly documents = computed(()=>{
    const metadata = this.metadata();
    const docs: {label:string;tile:Tile;doc:ReturnType<typeof indexText>;entry?:Entry}[] = [];
    const add = (label:string,tile:Tile,tags:string[]=[],entry?:Entry,description='') => {
      if (!tile.title?.trim()) return;
      docs.push({label,tile,entry,doc:indexText(tile.title,[tile.subtitle,...tags],description)});
    };
    for (const t of this.library()) {
      const e = metadata.get(t.id) ?? recordingEntry(t.row!);
      add('Recordings',{...t,params:e.params,subtitle:e.episode || t.subtitle},
        [e.shelf,t.subtitle,...e.genres ?? [],...e.cast ?? [],e.date ? String(new Date(e.date).getFullYear()) : ''], e, e.description);
    }
    for (const c of this.channels()) add('Channels',c);
    for (const t of this.tracks()) if (!t.adTag) add('Music',{id:t.id,title:t.title,subtitle:t.artist,route:'/music',params:{play:t.id},art:t.artworkUrl},[t.album ?? '']);
    for (const p of this.podcasts()) add('Podcasts',{id:p.feed_url,title:p.title,subtitle:p.author || 'Subscribed',route:'/podcasts/subscribed',params:{q:p.title},art:p.image});
    for (const e of this.episodes()) add('Podcast episodes',{id:e.episodeId,title:e.title,subtitle:e.podcastTitle,route:'/podcasts/subscribed',params:{q:e.podcastTitle}});
    for (const g of this.games()) add('Games',g);
    for (const r of this.extra()) add('Radio',r);
    for (const c of this.follows() ?? []) add('YouTube',{id:'channel:'+c.channelId,title:c.title,subtitle:'Following',art:c.thumbnailUrl,route:'/youtube',params:{channel:c.channelId}});
    for (const {video:v} of this.videos()?.saved ?? []) add('YouTube',{id:'video:'+v.videoId,title:v.title,subtitle:v.channel,art:v.thumbnailUrl,route:'/youtube',params:{saved:v.videoId}});
    return docs;
  });

  readonly results = computed(() => {
    if (!this.term()) return [];
    const {text,movie,seconds,unwatched} = this.intent();
    const match = matcher(text);
    const hiddenEpisodes = new Set<string>();
    const groups = new Map<string,{tile:Tile;score:number}[]>();
    const seen = unwatched ? new Set(this.history().map(t=>t.id)) : null;
    const add = (label:string,tile:Tile,score:number) => {
      if (!score) return;
      const items = groups.get(label) ?? [];
      items.push({tile,score});
      groups.set(label,items);
    };
    if (seen) for (const id of seen) {
      const e = this.metadata().get(id);
      if (e?.episode) hiddenEpisodes.add(showKey(e.title+' '+e.episode));
    }
    for (const {tile,doc,label,entry} of this.documents()) {
      if (movie && entry?.shelf!=='Movies') continue;
      if (seconds!=null && (!entry?.seconds || entry.seconds>=seconds)) continue;
      if (seen && (!entry || seen.has(tile.id) || (entry.episode && hiddenEpisodes.has(showKey(entry.title+' '+entry.episode))))) continue;
      add(label,tile,match(doc));
    }
    if (!unwatched && seconds==null) {
      const guide = new Map([...this.guideTitles(),...this.upcoming()].map(t=>[t.key,t]));
      for (const t of guide.values()) {
        if (movie && t.kind!=='movie') continue;
        const next = t.airings.find(a=>a.endMs>this.now());
        if (!next) continue;
        const when = next.startMs<this.now() ? 'Live now' : new Date(next.startMs).toLocaleString(undefined,{weekday:'short',hour:'numeric',minute:'2-digit'});
        const tile = {...upcoming(t.title,when+' · '+next.channelName),id:t.key,programId:t.programId};
        add('Movies & TV guide',tile,match(indexText(t.title,[next.channelName,...t.genres],t.description ?? '')));
      }
    }
    return [...groups].map(([label,items])=>{
      items.sort((a,b)=>b.score-a.score);
      const tiles = items.map(i=>i.tile);
      return {label,score:items[0].score,items:label==='Recordings' ? distinct(tiles,8) : tiles.slice(0,8)};
    }).sort((a,b)=>b.score-a.score);
  });

  readonly hints = computed(()=>{
    if (!this.term()) return this.recentQueries();
    return [...new Set(this.results().flatMap(s=>s.items.map(t=>t.title)))]
      .filter(title=>fold(title)!==fold(this.query())).slice(0,4);
  });

  changeQuery(value:string):void {
    this.scope.set('All');
    this.query.set(value);
    this.hintsOpen.set(!!value);
  }

  remember(value=this.query()):void {
    const term=value.trim().slice(0,120);
    if (!term) return;
    this.hintsOpen.set(false);
    this.saveQueries([term,...this.recentQueries().filter(t=>fold(t)!==fold(term))].slice(0,6));
  }

  saveQueries(terms:string[]):void {
    this.recentQueries.set(terms);
    try { localStorage.setItem('discovery.recent.'+this.viewing.profile(),JSON.stringify(terms)); } catch { /* session only */ }
  }

  readonly activeScope = computed(()=>this.results().some(s=>s.label===this.scope()) ? this.scope() : 'All');
  readonly visible = computed<{label: string; items: Tile[]; recent?: boolean}[]>(() =>
    this.term() ? this.results().filter(s=>this.activeScope()==='All' || s.label===this.activeScope()) : this.shelves());

  constructor() {
    effect(onCleanup=>{
      const rows = this.library();
      if (!this.media.available || !rows.length) return;
      let stale=false;
      onCleanup(()=>{stale=true;});
      void (async()=>{
        const entries:Entry[]=[];
        for (let i=0;i<rows.length && !stale;i+=12) {
          const batch = rows.slice(i,i+12);
          const meta = await this.media.recordingSdMetaLoadMany(batch.map(t=>t.id)).catch(()=>null);
          batch.forEach((t,j)=>{
            const item = recordingEntry(t.row!,meta?.[j]);
            // Keep large poster data out of the search index.
            delete item.art;
            entries.push(item);
          });
        }
        if (!stale) this.metadata.set(new Map(classifyRecordings(entries).map(e=>[e.id,e])));
      })();
    });
    effect(() => {
      const profile = this.viewing.profile();
      this.changeQuery('');
      this.extra.set([]);
      this.recentQueries.set([]);
      try {
        const terms:unknown = JSON.parse(localStorage.getItem('discovery.recent.'+profile) || '[]');
        if (Array.isArray(terms)) this.recentQueries.set(terms.filter(t=>typeof t==='string').slice(0,6));
      } catch { /* Ignore invalid local history. */ }
      void this.viewing.load(profile);
      if (!this.media.available) return;
      this.channels.set([]);
      this.podcasts.set([]);
      void this.media.podcastsList(profile).then(rows => {
        if (profile === this.viewing.profile() && !this.disposed) this.podcasts.set(rows ?? []);
      }).catch(() => {});
      this.guideTitles.set([]);
      void this.loadChannels(profile);
      void this.media.autoRecordStatus().then(s => this.suggestions.set(s?.candidates ?? [])).catch(() => {});
    });
    let gamesRequested = false;
    let radioProfile = 0;
    effect(onCleanup=>{
      const profile = this.viewing.profile();
      if (!this.media.available || !this.term()) return;
      const timer = setTimeout(()=>{
        if (!gamesRequested) {
          gamesRequested=true;
          void this.bridge.steamLibrary().then(library=>{
            if (!library) { gamesRequested=false; return; }
            this.games.set(library.games.map(g=>({id:String(g.appId),title:g.name,subtitle:'Steam',route:'/gaming',params:{game:g.appId},art:g.headerUrl || g.iconUrl})));
          }).catch(()=>{gamesRequested=false;});
        }
        if (radioProfile!==profile) {
          radioProfile=profile;
          void this.media.radioSubscriptionsList(profile).then(stations=>{
            if (profile===this.viewing.profile()) this.extra.set((stations ?? []).map(r=>({id:r.stationUuid,title:r.name,subtitle:r.country || 'Radio',route:'/radio',params:{q:r.name},art:r.favicon})));
          }).catch(()=>{radioProfile=0;});
        }
      },200);
      onCleanup(()=>clearTimeout(timer));
    });
    effect(onCleanup => {
      const saved = Array.from(this.viewing.saved().values());
      this.alerts.set(new Map());
      let stale = false;
      void this.loadWatchAlerts(saved, () => stale);
      onCleanup(() => { stale = true; });
    });
    effect(onCleanup => {
      const intent = this.intent();
      const q = intent.unwatched || intent.seconds!=null ? '' : intent.text;
      this.upcoming.set([]);
      this.searchFailed.set(false);
      this.searching.set(!!q && this.media.available);
      if (!q || !this.media.available) return;
      let stale = false;
      const timer = setTimeout(async () => {
        const guide = await this.media.upcomingGuide({ days: 14, query: q, kind: 'all', limit: 8 }).catch(() => null);
        if (stale) return;
        this.upcoming.set(guide?.titles ?? []);
        this.searchFailed.set(!guide);
        this.searching.set(false);
      }, 300);
      onCleanup(() => { stale = true; clearTimeout(timer); });
    });
    effect(onCleanup => {
      const items = this.visible().flatMap(s => s.items).filter(t => t.row || t.programId);
      if (!this.media.available || !items.length) return;
      const timer = setTimeout(() => {
        for (const item of items) {
          if (this.attempted.has(item.id)) continue;
          this.attempted.add(item.id);
          this.queue.push(item);
        }
        void this.loadArt();
      }, 180);
      onCleanup(() => clearTimeout(timer));
    });
    effect(onCleanup => {
      const profile = this.viewing.profile();
      const syncLayout = () => {
        if (!document.hidden) void this.preferences.refresh(profile);
      };
      syncLayout();
      const layoutTimer = setInterval(syncLayout, 5000);
      window.addEventListener('focus', syncLayout);
      document.addEventListener('visibilitychange', syncLayout);
      onCleanup(() => {
        clearInterval(layoutTimer);
        window.removeEventListener('focus', syncLayout);
        document.removeEventListener('visibilitychange', syncLayout);
      });
      let busy = false;
      const sync = async () => {
        if (busy || document.hidden || !this.media.available || this.viewing.changing()) return;
        busy = true;
        try { await this.viewing.load(profile); } finally { busy = false; }
      };
      const poll = setInterval(sync, 10000);
      window.addEventListener('focus', sync);
      document.addEventListener('visibilitychange', sync);
      onCleanup(() => {
        clearInterval(poll);
        window.removeEventListener('focus', sync);
        document.removeEventListener('visibilitychange', sync);
      });
      const refresh = setInterval(() => {
        if (this.media.available && !document.hidden) void this.loadChannels(profile);
      }, 300000);
      onCleanup(() => clearInterval(refresh));
    });
    effect(onCleanup => {
      const timer = setInterval(() => this.now.set(Date.now()), 60000);
      onCleanup(() => clearInterval(timer));
    });
  }

  ngOnDestroy(): void { this.disposed = true; }

  private async loadChannels(profile: number): Promise<void> {
    // The same first page as Coming up includes programmes already underway
    // on both antenna and internet stations. Never fetch the whole XMLTV grid.
    const [favorites, mapped, guide] = await Promise.all([
      this.media.favoritesList('iptv', profile).catch(() => null),
      this.media.listStationMappings().catch(() => []),
      this.media.upcomingGuide({ days: 1, kind: 'all', limit: 150 }).catch(() => null),
    ]);
    if (profile !== this.viewing.profile() || this.disposed) return;
    const names = new Map((favorites ?? []).map(r => [r.station_id, r.name || r.station_id]));
    for (const row of mapped ?? []) {
      if (row.station_id && row.channel_url) names.set(row.station_id, row.channel_name || row.station_id);
    }
    const live = new Map<string, Programme>();
    const now = Date.now();
    for (const title of guide?.titles ?? []) {
      for (const airing of title.airings) {
        const { stationId: id, channelName: channel, startMs, endMs } = airing;
        names.set(id, channel);
        if (startMs > now || endMs <= now || !airing.recordable || live.has(id) ||
          /no longer available|off air|no information/i.test(title.title)) continue;
        live.set(id, { id, title: title.title, subtitle: channel, start: startMs, end: endMs,
          route: '/iptv', params: { station: id }, programId: title.programId });
      }
    }
    this.guideTitles.set(guide?.titles ?? []);
    this.channels.set(Array.from(names, ([id, name]) => live.get(id) ?? {
      id, title: name, subtitle: 'TV guide', route: '/iptv', params: { q: name },
    }));
  }

  private async loadWatchAlerts(titles: string[], cancel: () => boolean): Promise<void> {
    const alerts = new Map<string, string>();
    for (const title of titles) {
      if (cancel()) return;
      const guide = await this.media.upcomingGuide({ days: 14, query: title, limit: 12 }).catch(() => null);
      if (cancel()) return;
      const next = guide?.titles?.find(t => showKey(t.title) === showKey(title))?.airings
        .find(a => a.endMs > Date.now());
      if (next) {
        const when = next.startMs <= Date.now() ? 'Now' :
          new Date(next.startMs).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
        alerts.set(showKey(title), when + ' · ' + next.channelName);
        this.alerts.set(new Map(alerts));
      }
    }
  }

  // Read saved SD posters in one batch before asking for a frame. Limit
  // concurrent decoder work to one file and skip tiles that left the screen.
  private async loadArt(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.disposed) {
        const batch = this.queue.splice(0, 8);
        const recordings = batch.filter(t => t.row);
        const meta = recordings.length ? await this.media.recordingSdMetaLoadMany(recordings.map(t => t.id)).catch(() => null) : [];
        const missing: Tile[] = [];
        for (const [i, t] of recordings.entries()) {
          const image = meta?.[i]?.images?.[0];
          const genres = meta?.[i]?.genres;
          const blurb = meta?.[i]?.description || meta?.[i]?.episodeDescription;
          if (typeof blurb === 'string') this.synopsis.update(m => new Map(m).set(t.id, blurb));
          if (Array.isArray(genres) && genres[0]) this.genres.update(m => new Map(m).set(t.id, genres));
          if (typeof image === 'string' && image.startsWith('data:image/')) {
            this.artwork.update(m => new Map(m).set(t.id, image));
          } else missing.push(t);
        }
        const urls = missing.length ? await this.media.iptvShowArt(missing.map(t => ({
          title: t.title, channel: t.row!.channel, atMs: Date.parse(t.row!.started_at) || null,
        }))).catch(() => null) : [];
        for (const [i, t] of missing.entries()) {
          if (this.disposed) return;
          if (urls?.[i]) { this.artwork.update(m => new Map(m).set(t.id, urls[i]!)); continue; }
          if (!this.visible().some(s => s.items.some(v => v.id === t.id))) {
            this.attempted.delete(t.id);
            continue;
          }
          const thumb = await this.bridge.recordingThumbnailLoad(t.id).catch(() => null);
          const path = thumb?.thumbPath || await this.media.recordingPosterFrame(t.id).catch(() => null);
          const url = path && await this.bridge.nativePathUrl(path).catch(() => null);
          if (url) this.artwork.update(m => new Map(m).set(t.id, url));
        }
        for (const t of batch) {
          if (this.disposed) return;
          if (!t.programId) continue;
          const detail = await this.media.sdEpgProgramDetail(t.programId).catch(() => null);
          const picture = detail?.artwork?.[0];
          if (picture) this.artwork.update(m => new Map(m).set(t.id, imageDataUrl(picture.mime, picture.dataBase64)));
        }
      }
    } finally { this.running = false; }
  }
}
