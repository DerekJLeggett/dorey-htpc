import { Routes } from '@angular/router';
import { IptvViewerComponent } from './components/iptv-viewer/iptv-viewer.component';

export const iptvRoutes: Routes = [
  { path: '', component: IptvViewerComponent },
  { path: '**', redirectTo: '' }
];
