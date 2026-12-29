import { Component, computed, inject, signal, OnDestroy } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { IptvRecordingSchedulerService, type IptvScheduledRecording as Booking } from '../services/iptv-recording-scheduler.service';
import { NativeMediaService } from '../services/native-media.service';
import type { LibraryRecordingRow } from '../services/native-media.types';
import { alternateBookings, tuningFailures, checkSlot, forecast, GiB } from '../services/dvr-planner';
import { attentionRows } from '../services/dvr-attention.util';
import { describeTunerConflict } from '../services/tuner-conflict.util';
import { captureTitle } from '../services/recording-title.util';
import { isProtected, setProtected, loadPolicy } from '../services/recording-retention.util';

@Component({
  selector:'app-dvr-planner', standalone:true, imports:[DatePipe, DecimalPipe, RouterLink],
  templateUrl:'./dvr-planner.html', styleUrl:'./dvr-planner.css'
})
export class DvrPlanner implements OnDestroy {
  readonly scheduler = inject(IptvRecordingSchedulerService);
  readonly media = inject(NativeMediaService);
  readonly now = signal(Date.now());
  readonly disk = signal<{free_bytes:number;total_bytes:number}|null>(null);
  readonly library = signal<LibraryRecordingRow[]>([]);
  readonly loading = signal(false);
  readonly notice = signal('');
  readonly reserve = signal(Math.max(1,loadPolicy().minFreeGb || 10));
  readonly reserves = [...new Set([1,10,25,50,100,this.reserve()])].sort((a,b)=>a-b);
  readonly report = computed(()=>forecast(this.scheduler.upcoming(),this.now(),this.disk()?.free_bytes ?? null,this.reserve()*GiB));
  readonly attention = computed(()=>attentionRows(this.scheduler.schedules(),this.now()));
  readonly describe = describeTunerConflict;
  readonly failures = computed(()=>tuningFailures(this.scheduler.schedules(),this.now()));
  readonly queue = computed(()=>this.scheduler.upcoming().filter(r=>r.endTimeMs>this.now()));
  readonly tabs = ['Schedule','Attention','Storage'];
  readonly tab = signal('Schedule');
  readonly filter = signal('');
  readonly filtered = computed(()=>this.queue().filter(r=>
    [r.showTitle,r.episodeTitle,r.channelName].join(' ').toLowerCase().includes(this.filter().trim().toLowerCase())));
  readonly files = computed(()=>this.library().filter(r=>r.status==='completed' && r.kind==='iptv' && r.size_bytes)
    .sort((a,b)=>b.size_bytes!-a.size_bytes!).map(r=>({
      id:r.file_path,title:captureTitle(r.title ?? '',r.channel),date:r.started_at,size:r.size_bytes!
    })));
  readonly protections = signal(0);
  readonly selected = signal(new Set<string>());
  readonly reclaimable = computed(()=>this.files().filter(f=>this.selected().has(f.id) && !this.protectedFile(f.id))
    .reduce((sum,f)=>sum+f.size,0));
  readonly title = signal<Booking|null>(null);
  readonly alternatives = signal<Booking[]>([]);
  readonly checking = signal(false);
  readonly saving = signal(false);
  readonly choice = signal<Booking|null>(null);
  readonly message = signal('');
  readonly current = computed(()=>this.scheduler.schedules().find(r=>r.id===this.title()?.id));
  readonly options = computed(()=>this.alternatives().map(row=>({row,reason:this.reason(row)})));
  private request = 0;
  private timer = setInterval(()=>{
    this.now.set(Date.now());
    if (!document.hidden && !this.loading()) void this.refresh(false);
  },60000);

  constructor(){ void this.refresh(); }
  ngOnDestroy():void { clearInterval(this.timer); this.request++; }

  gib(bytes:number):number { return bytes/GiB; }
  async refresh(full=true):Promise<void> {
    if (this.loading()) return;
    this.loading.set(true);
    try {
      const [disk,files] = await Promise.all([
        this.media.recordingsDiskSpace().catch(()=>null),
        full ? this.media.recordingsLibrary() : Promise.resolve(null),
        this.scheduler.refreshQueue()
      ]);
      this.disk.set(disk);
      if (files) this.library.set(files);
      this.now.set(Date.now());
    } catch { this.notice.set('Refresh failed. Check the recording server.'); }
    finally { this.loading.set(false); }
  }
  protectedFile(id:string):boolean {
    this.protections();
    try { return isProtected(id); } catch { return false; }
  }
  protect(id:string):void {
    const value = !this.protectedFile(id);
    setProtected(id,value);
    this.protections.update(n=>n+1);
    if (this.protectedFile(id)!==value) this.notice.set('Browser storage unavailable.');
    if (value && this.selected().has(id)) this.toggle(id);
  }
  toggle(id:string):void {
    const next = new Set(this.selected());
    if (!next.delete(id)) next.add(id);
    this.selected.set(next);
  }
  private reason(candidate:Booking):string {
    const s=this.scheduler, current=this.current();
    if (s.queueUnavailable() || !current || current.status!==this.title()?.status) return 'Queue changed or unavailable';
    return checkSlot(current,candidate,s.schedules(),{
      ota:s.otaCapacity()||s.tunerCount(),tuners:s.tunerCount(),streams:s.iptvCapacity(),
      budget:{units:s.otaUnits(),hdUnits:s.otaHdUnits(),programUnits:s.otaProgramUnits()}
    },Date.now());
  }
  async find(id:string,panel:HTMLDialogElement):Promise<void> {
    const row = this.scheduler.schedules().find(r=>r.id===id);
    if (!row) return;
    const token = ++this.request;
    this.title.set(row);
    this.notice.set('');
    this.message.set('');
    this.choice.set(null);
    this.alternatives.set([]);
    this.checking.set(true);
    panel.showModal();
    const guide = await this.media.upcomingGuide({query:row.showTitle,days:30,kind:'all',limit:100}).catch(()=>null);
    if (token!==this.request) return;
    this.checking.set(false);
    if (!guide) { this.message.set('Guide unavailable. Try again later.'); return; }
    this.alternatives.set(alternateBookings(row,guide.titles,Date.now()));
    if (!this.alternatives().length) this.message.set('No other recordable airings of this title in the next 30 days.');
  }
  async confirm(panel:HTMLDialogElement):Promise<void> {
    const next=this.choice(), original=this.title();
    if (!next || !original || this.saving()) return;
    this.saving.set(true);
    try {
      await this.scheduler.refreshQueue();
      const reason=this.reason(next);
      if (reason) throw new Error(reason);
      if (original.status==='scheduled') await this.scheduler.moveAiring(original.id,next);
      else await this.scheduler.schedule(next);
      const booked=this.scheduler.upcoming().some(r=>r.stationId===next.stationId && r.startTimeMs===next.startTimeMs);
      if (!booked || this.scheduler.queueUnavailable()) throw new Error('Refresh the queue to verify the booking.');
      this.notice.set('Scheduled '+original.showTitle+' on '+next.channelName+' for '+new Date(next.startTimeMs).toLocaleString()+'.');
      panel.close();
    } catch (error) {
      this.message.set(error instanceof Error ? error.message : 'Booking not confirmed. Check the queue.');
      this.choice.set(null);
    } finally { this.saving.set(false); }
  }
}
