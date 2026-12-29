import { Routes } from '@angular/router';

// All route components are lazy-loaded (loadComponent): the previous eager
// imports pulled the 3,480-line IPTV viewer, radio, podcasts, and feeds into
// the main bundle (1.9MB), making first paint on TV browsers noticeably slow.
// With lazy routes the main bundle shrinks to the shell and each page streams
// in on first navigation, then comes from the service-worker cache.
export const routes: Routes = [
  {
    path: 'dvr',
    loadComponent: () => import('./components/dvr-planner').then(m => m.DvrPlanner),
  },
  {
    path: 'library',
    loadComponent: () => import('./components/library').then(m => m.Library),
  },
  {
    path: 'about',
    loadComponent: () => import('./components/about/about.component').then(m => m.AboutComponent),
  },
  {
    // The Feature Flags settings UI was removed (browser capability now
    // decides everything); old links/bookmarks land on About.
    path: 'settings/flags',
    redirectTo: '/about',
    pathMatch: 'full',
  },
  {
    path: 'radio',
    loadComponent: () => import('./components/radio-browser/radio-browser.component').then(m => m.RadioBrowserComponent),
  },
  {
    // The MUSIC library: songs cut out of radio captures (HD Radio PSD / ICY
    // metadata), a separate library from the TV recordings index.
    path: 'music',
    loadComponent: () => import('./components/music-library/music-library.component').then(m => m.MusicLibraryComponent),
  },
  {
    // Entity index built from podcast transcripts and RSS articles.
    path: 'entities',
    loadComponent: () => import('./components/entities/entities.component').then(m => m.EntitiesComponent),
  },
  {
    path: 'radio/recordings',
    loadComponent: () => import('./components/radio-recordings/radio-recordings.component').then(m => m.RadioRecordingsComponent),
  },
  {
    path: 'podcasts',
    loadComponent: () => import('./components/podcast-browser/podcast-browser.component').then(m => m.PodcastBrowserComponent),
  },
  {
    path: 'podcasts/subscribed',
    loadComponent: () => import('./components/podcast-subscribed-list/podcast-subscribed-list.component').then(m => m.PodcastSubscribedListComponent),
  },
  {
    path: 'feeds',
    loadComponent: () => import('./components/feed-browser/feed-browser.component').then(m => m.FeedBrowserComponent),
  },
  {
    path: 'subscriptions',
    loadComponent: () => import('./components/subscriptions/subscriptions.component').then(m => m.SubscriptionsComponent),
  },
  {
    path: 'iptv',
    children: [
      { path: '', loadComponent: () => import('./components/iptv-viewer/iptv-viewer.component').then(m => m.IptvViewerComponent) },
      { path: 'recordings', loadComponent: () => import('./components/recordings-list/recordings-list.component').then(m => m.RecordingsListComponent) },
    ]
  },
  {
    // What is COMING UP: the next 30 days of every lineup, grouped by title
    // with genre/rating filters and a record button that picks the earliest
    // airing without a scheduling conflict. The EPG page is the now/next
    // window; this one is the DVR's question.
    path: 'upcoming',
    loadComponent: () => import('./components/upcoming/upcoming.component').then(m => m.UpcomingComponent),
  },
  {
    path: 'media',
    loadComponent: () => import('./components/unified-media-player/unified-media-player.component').then(m => m.UnifiedMediaPlayerComponent),
  },
  {
    path: 'pose-demo',
    loadComponent: () => import('./components/pose-demo/pose-demo.component').then(m => m.PoseDemoComponent),
  },
  {
    // A phone in place of a TV remote: presses land on the machine that is
    // showing the app (see services/remote-key.service.ts for why a box with
    // no usable IR receiver needs one).
    path: 'remote',
    loadComponent: () => import('./components/remote/remote.component').then(m => m.RemoteComponent),
  },
  { path: '', loadComponent: () => import('./components/home/home.component').then(m => m.HomeComponent), pathMatch: 'full' },
  {
    // The car shopper: Auto.dev listings, one API call per search. A page and
    // not a ninth header tab — the bar is measured at eight labels.
    path: 'cars',
    loadComponent: () => import('./components/car-shopper/car-shopper.component').then(m => m.CarShopperComponent),
  },
  {
    // The grocery shelf: Kroger's own catalogue — stores near a ZIP, and what
    // one store sells at what price. Read-only on purpose: a cart is a customer
    // sign-in and a write, which is a different piece of work.
    path: 'grocery',
    loadComponent: () => import('./components/grocery/grocery.component').then(m => m.GroceryComponent),
  },
  {
    // YouTube on the person's OWN Google account: the sign-in comes back to a
    // loopback listener on this box, search and playlist writes go through the
    // Data API, and playback is YouTube's own IFrame player (their terms — the
    // shell never fetches a video stream).
    path: 'youtube',
    loadComponent: () => import('./components/youtube/youtube.component').then(m => m.YoutubeComponent),
  },
  {
    // Gaming: Steam first, then Twitch. The page began as `/twitch` alone and
    // is now the header's GAMING section — the signed-in account's Steam
    // library, each game's news and the biggest channel streaming it. The old
    // path stays a redirect, because bookmarks and the dashboard chip still
    // point at it.
    path: 'gaming',
    loadComponent: () => import('./components/twitch/twitch.component').then(m => m.TwitchComponent),
  },
  { path: 'twitch', redirectTo: 'gaming', pathMatch: 'full' },
  {
    // Terrain drive: route coordinates over 3D buildings and AWS terrain.
    path: 'drive',
    loadComponent: () => import('./components/drive/drive.component').then(m => m.DriveComponent),
  },
  {
    // A 3D world view centred on the person: OpenFreeMap's keyless vector
    // basemap (with its own extruded buildings), AWS terrain tiles for relief,
    // and an overlay slot — GeoJSON, or a PMTiles file built from Overture,
    // which ships Parquet and therefore cannot be fetched by a page itself.
    path: 'world',
    loadComponent: () => import('./components/world-view/world-view.component').then(m => m.WorldViewComponent),
  },
  {
    // What the box's own receiver last heard, plotted as a SPECTRUM. A sweep
    // carries a frequency, a bandwidth and a level — no bearing and no position
    // — so this cannot be a layer on the world map without inventing geography.
    path: 'sigint',
    loadComponent: () => import('./components/sigint/sigint.component').then(m => m.SigintComponent),
  },
  {
    // One place to answer "is the box healthy?" without a shell on it: host,
    // tuners, media store, local AI and updates, plus a copyable report.
    path: 'diagnostics',
    loadComponent: () => import('./components/diagnostics/diagnostics.component').then(m => m.DiagnosticsComponent),
  },
  { path: '**', redirectTo: '' }
];
