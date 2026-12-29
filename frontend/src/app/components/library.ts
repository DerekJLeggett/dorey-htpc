import { Component, computed, effect, inject, signal, untracked, viewChild, ElementRef } from '@angular/core';
import { DatePipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ProxiedArtworkDirective } from '../directives/proxied-artwork.directive';
import { NativeBridgeService } from '../services/native-bridge.service';
import { NativeMediaService } from '../services/native-media.service';
import { ViewingService } from '../services/viewing.service';
import { classifyRecordings, consolidate, Entry, playableRecording, recordingEntry, songEntry } from '../services/library-catalog';
import { indexText, matcher } from '../services/discovery';
import { showKey } from '../services/recording-title.util';

@Component({
  standalone: true,
  selector: 'app-library',
  imports: [DatePipe, RouterLink, ProxiedArtworkDirective],
  templateUrl: './library.html',
  styleUrl: './library.css'
})
export class Library {
  private media = inject(NativeMediaService);
  private bridge = inject(NativeBridgeService);
  readonly viewing = inject(ViewingService);
  private sources = signal(new Map<string, Entry[]>());
  readonly pending = signal(0);
  readonly failed = signal<string[]>([]);
  private panel = viewChild<ElementRef<HTMLDialogElement>>('panel');
  readonly selected = signal('');
  readonly query = signal('');
  readonly shelf = signal('All');
  readonly genre = signal('');
  readonly source = signal('');
  readonly year = signal('');
  readonly length = signal('');
  readonly status = signal('');
  readonly order = signal('Title');
  readonly limit = signal(24);
  readonly refresh = signal(0);
  readonly posters = signal(new Map<string,string>());
  readonly entries = computed(() => {
    const items = Array.from(this.sources().values()).flat();
    const saved = this.viewing.saved();
    const seen = new Set<string>();
    const result = items.map((item): Entry => {
      if (!item.recording) return item;
      const key = showKey(item.title);
      seen.add(key);
      const p = this.viewing.get(item.id);
      const duration = p?.duration || item.seconds || 0;
      const finished = !!p && (p.finished || (duration > 0 && duration - p.seconds <= 5));
      return {...item, saved:saved.has(key), finished, progress: finished ? 0 : p?.seconds || 0, seconds:duration};
    });
    for (const [id,title] of saved) {
      if (!seen.has(id)) result.push({id, title, shelf:'Watchlist', source:'TV guide', subtitle:'Check upcoming airings',
        route:'/upcoming', params:{q:title}, saved:true});
    }
    return result;
  });
  readonly groups = computed(() => consolidate(this.entries()));
  readonly counts = computed(() => {
    const groups = this.groups();
    const counts = new Map([['All',groups.length], ['Saved',groups.filter(g=>g.items.some(t=>t.saved)).length]]);
    for (const g of groups) if (g.shelf !== 'Watchlist') counts.set(g.shelf,(counts.get(g.shelf) ?? 0)+1);
    return [...counts].sort(([a],[b])=>this.tabs.indexOf(a)-this.tabs.indexOf(b));
  });
  private readonly tabs = ['All','Saved','Movies','TV shows','Recordings','Live TV','Music','Radio','Podcasts','YouTube','Games'];
  readonly genres = computed(() => [...new Set(this.groups().flatMap(g=>g.genres))].sort());
  readonly providers = computed(() => [...new Set(this.entries().map(t=>t.source))].sort());
  readonly years = computed(() => [...new Set(this.entries().filter(t=>t.recording && t.date).map(t=>String(new Date(t.date!).getFullYear())))].sort().reverse());
  readonly results = computed(() => {
    const match = matcher(this.query());
    const matches = this.entries().filter(t => {
      if (this.shelf() === 'Saved' ? !t.saved : this.shelf() !== 'All' && this.shelf() !== t.shelf) return false;
      if (this.source() && this.source() !== t.source) return false;
      if (this.genre() && !t.genres?.includes(this.genre())) return false;
      if (this.year() && (!t.recording || !t.date || String(new Date(t.date).getFullYear()) !== this.year())) return false;
      if (this.status() && (!t.recording || this.status() !== (t.finished ? 'Watched' : t.progress ? 'In progress' : 'Unwatched'))) return false;
      if (this.length() && (!t.seconds || this.length() !== (t.seconds < 1800 ? 'Short' : t.seconds < 5400 ? 'Medium' : 'Long'))) return false;
      return match(indexText(t.title,[t.episode ?? '',t.subtitle,t.source,t.shelf,...t.genres ?? [],...t.cast ?? []],t.description))>0;
    });
    const groups = consolidate(matches);
    const order = this.order();
    return groups.sort((a,b) => (order === 'Recent' ? (b.items[0].date || 0)-(a.items[0].date || 0) :
      order === 'Type' ? a.shelf.localeCompare(b.shelf) : 0) || a.title.localeCompare(b.title));
  });
  readonly visible = computed(() => this.results().slice(0,this.limit()));
  readonly detail = computed(() => this.results().find(g=>g.key === this.selected()));
  readonly filters = signal(false);
  readonly increment = (n:number) => n+1;
  readonly more = (n:number) => n+24;
  readonly durations: Record<string,string> = {Short:'Under 30 min', Medium:'30–89 min', Long:'90+ min'};
  readonly fields = computed(()=>[
    {name:'Source',value:this.source,options:this.providers()},
    {name:'Genre',value:this.genre,options:this.genres()},
    {name:'Recorded year',value:this.year,options:this.years()},
    {name:'Duration',value:this.length,options:Object.keys(this.durations)},
    {name:'Watch status',value:this.status,options:['Unwatched','In progress','Watched']}
  ]);
  readonly active = computed(()=>this.fields().filter(f=>f.value()).length);
  initial(title:string):string { return title.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() || '♪'; }
  duration(s:number):string { return Math.floor(s/60)+' min '+Math.floor(s%60)+' sec'; }
  action(t:Entry):string {
    if (t.recording) return t.finished ? 'Play again' : t.progress ? 'Resume' : 'Play recording';
    if (t.source === 'Saved videos') return 'Play on YouTube';
    if (t.source === 'Downloads') return 'Open podcast';
    return t.shelf === 'Music' ? 'Play track' : t.shelf === 'Watchlist' ? 'Find airings' : 'Open in '+(t.shelf === 'Games' ? 'Gaming' : t.shelf);
  }
  reset(): void {
    for (const filter of [this.genre,this.source,this.year,this.length,this.status,this.query]) filter.set('');
    this.shelf.set('All');
    this.limit.set(24);
  }
  constructor() {
    effect(()=>{
      if (!this.detail()) this.panel()?.nativeElement.close();
    });
    effect(cleanup => {
      const id = this.viewing.profile();
      let busy = false;
      const sync = async () => {
        if (busy || document.hidden || this.viewing.changing()) return;
        busy = true;
        try { await this.viewing.load(id); } finally { busy = false; }
      };
      const timer = setInterval(sync,10000);
      window.addEventListener('focus',sync);
      cleanup(()=>{
        clearInterval(timer);
        window.removeEventListener('focus',sync);
      });
      this.reset();
    });
    effect(cleanup => {
      const id = this.viewing.profile();
      this.refresh();
      let disposed = false;
      this.sources.set(new Map());
      this.failed.set([]);
      this.posters.set(new Map());
      this.selected.set('');
      this.pending.set(0);
      cleanup(()=>{ disposed = true; });
      const load = async (name:string, read:()=>Promise<Entry[] | null>) => {
        this.pending.update(n=>n+1);
        try {
          const items = await read();
          if (disposed) return;
          if (!items) throw Error(name);
          this.sources.update(m=>new Map(m).set(name,items));
        } catch {
          if (!disposed) this.failed.update(v=>[...v,name]);
        } finally {
          if (!disposed) this.pending.update(n=>n-1);
        }
      };
      untracked(()=>{
        void this.viewing.load(id);
        void load('DVR',async()=>{
          const rows = (await this.media.recordingsLibrary()).filter(playableRecording);
          const entries:Entry[] = [];
          for (let i=0; i<rows.length && !disposed; i+=12) {
            const batch = rows.slice(i,i+12);
            const meta = await this.media.recordingSdMetaLoadMany(batch.map(r=>r.file_path)).catch(()=>null);
            batch.forEach((row,j)=>entries.push(recordingEntry(row,meta?.[j])));
          }
          return classifyRecordings(entries);
        });
        void load('Music library',async()=> (await this.media.musicTracks()).filter(t=>!t.adTag).map(songEntry));
        void load('Steam',async()=> (await this.bridge.steamLibrary())?.games.map(g=>({
          id:String(g.appId),title:g.name,shelf:'Games',source:'Steam',subtitle:'Steam',art:g.headerUrl || g.iconUrl,
          route:'/gaming',params:{game:g.appId},date:g.lastPlayedMs || 0
        })) ?? null);
        void load('Podcasts',async()=> (await this.media.podcastsList(id))?.map(p=>({
          id:String(p.podcast_id),title:p.title,shelf:'Podcasts',source:'Podcasts',subtitle:p.author || 'Subscription',
          saved:true,art:p.image,route:'/podcasts/subscribed',params:{q:p.title},date:Date.parse(p.subscribed_at)
        })) ?? null);
        void load('Downloads',async()=> (await this.media.podcastAiEpisodes(id))?.filter(e=>e.filePath && e.downloadState==='downloaded').map(e=>({
          id:'episode-'+e.episodeId,title:e.title,shelf:'Podcasts',source:'Downloads',subtitle:e.podcastTitle,
          route:'/podcasts/subscribed',params:{q:e.podcastTitle},date:e.publishedMs,seconds:e.durationSeconds ?? 0
        })) ?? null);
        void load('Saved videos',async()=> (await this.bridge.youtubeHistory())?.saved.map(({video,atMs})=>({
          id:video.videoId,title:video.title,shelf:'YouTube',source:'Saved videos',subtitle:video.channel,saved:true,
          art:video.thumbnailUrl,route:'/youtube',params:{saved:video.videoId},date:atMs
        })) ?? null);
        void load('YouTube',async()=> (await this.bridge.youtubeSubscriptions(id))?.map(c=>({
          id:c.channelId,title:c.title,shelf:'YouTube',source:'YouTube',subtitle:'Following',saved:true,
          art:c.thumbnailUrl,route:'/youtube',params:{channel:c.channelId},date:c.addedMs
        })) ?? null);
        void load('Radio',async()=> (await this.media.radioSubscriptionsList(id))?.map(s=>({
          id:s.stationUuid || String(s.id),title:s.name,shelf:'Radio',source:'Radio',subtitle:s.country || 'My lineup',
          saved:true,art:s.favicon,route:'/radio',params:{q:s.name}
        })) ?? null);
        void load('Live TV',async()=>{
          const [stations,favs,ota] = await Promise.all([this.media.listStationMappings(),
            this.media.favoritesList('iptv',id),this.media.favoritesList('broadcast',id)]);
          const channels = new Map<string,Entry>();
          for (const s of stations ?? []) if (s.station_id && s.channel_url) channels.set(s.station_id,{
            id:s.station_id,title:s.channel_name || s.station_id,source:'Live TV',shelf:'Live TV',
            subtitle:'TV lineup',route:'/iptv',params:{station:s.station_id}
          });
          for (const s of [...favs ?? [], ...ota ?? []]) channels.set(s.station_id,{
            id:s.station_id,title:s.name || channels.get(s.station_id)?.title || s.station_id,source:'Live TV',shelf:'Live TV',
            saved:true,subtitle:'Favorite channel',route:'/iptv',params:{station:s.station_id}
          });
          return [...channels.values()];
        });
      });
    });
    effect(cleanup=>{
      const rows = this.visible().filter(g=>!g.art && g.items[0].recording).map(g=>g.items[0])
        .filter(t=>!untracked(this.posters).has(t.id));
      if (!rows.length) return;
      let cancelled = false;
      cleanup(()=>{cancelled=true;});
      void (async()=>{
        for (let i=0; i<rows.length && !cancelled; i+=8) {
          const batch = rows.slice(i,i+8);
          const urls = await this.media.iptvShowArt(batch.map(t=>({title:t.title,channel:t.subtitle,atMs:t.date || null}))).catch(()=>null);
          for (const [j,t] of batch.entries()) {
            if (cancelled) return;
            let url = urls?.[j];
            if (!url) {
              const thumb = await this.bridge.recordingThumbnailLoad(t.id).catch(()=>null);
              if (thumb?.thumbPath) url = await this.bridge.nativePathUrl(thumb.thumbPath).catch(()=>null);
            }
            if (!cancelled) this.posters.update(m=>new Map(m).set(t.id,url || ''));
          }
        }
      })();
    });
  }
}
