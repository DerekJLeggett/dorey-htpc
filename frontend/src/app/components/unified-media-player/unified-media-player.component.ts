import { Component, ChangeDetectionStrategy } from '@angular/core';
import { RecordingsListComponent } from '../recordings-list/recordings-list.component';
import { SubscriptionsComponent } from '../subscriptions/subscriptions.component';
import { RadioRecordingsComponent } from '../radio-recordings/radio-recordings.component';
import { PodcastSubscribedListComponent } from '../podcast-subscribed-list/podcast-subscribed-list.component';

@Component({
  selector: 'app-unified-media-player',
  standalone: true,
  imports: [
    RecordingsListComponent,
    SubscriptionsComponent,
    RadioRecordingsComponent,
    PodcastSubscribedListComponent
  ],
  templateUrl: './unified-media-player.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./unified-media-player.component.css']
})
export class UnifiedMediaPlayerComponent {}
