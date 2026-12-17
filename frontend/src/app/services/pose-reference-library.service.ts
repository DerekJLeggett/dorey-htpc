import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

export type PoseReferenceDiscipline = 'boxing' | 'dance' | 'yoga';

export interface PoseReferenceLandmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

export interface PoseReferenceActivitySummary {
  id: string;
  discipline: PoseReferenceDiscipline;
  title: string;
  description: string;
  file: string;
}

interface PoseReferenceLibraryIndex {
  version: number;
  activities: PoseReferenceActivitySummary[];
}

export interface PoseReferenceActivity extends PoseReferenceActivitySummary {
  version: number;
  prompt?: string;
  referencePose: PoseReferenceLandmark[];
}

@Injectable({
  providedIn: 'root',
})
export class PoseReferenceLibraryService {
  private readonly http = inject(HttpClient);
  private indexPromise: Promise<PoseReferenceLibraryIndex> | null = null;
  private readonly activityPromises = new Map<string, Promise<PoseReferenceActivity>>();

  private toAbsoluteAssetPath(path: string): string {
    return path.startsWith('/') ? path : `/${path}`;
  }

  async listActivities(discipline?: PoseReferenceDiscipline): Promise<PoseReferenceActivitySummary[]> {
    const index = await this.getIndex();
    return discipline
      ? index.activities.filter((activity) => activity.discipline === discipline)
      : index.activities;
  }

  async loadActivity(activityId: string): Promise<PoseReferenceActivity> {
    const cached = this.activityPromises.get(activityId);
    if (cached) {
      return cached;
    }

    const loadPromise = this.loadActivityInternal(activityId);
    this.activityPromises.set(activityId, loadPromise);
    return loadPromise;
  }

  private async getIndex(): Promise<PoseReferenceLibraryIndex> {
    if (!this.indexPromise) {
      this.indexPromise = firstValueFrom(
        this.http.get<PoseReferenceLibraryIndex>('/assets/pose-coach/index.json')
      );
    }
    return this.indexPromise;
  }

  private async loadActivityInternal(activityId: string): Promise<PoseReferenceActivity> {
    const index = await this.getIndex();
    const summary = index.activities.find((activity) => activity.id === activityId);

    if (!summary) {
      throw new Error(`Unknown pose reference activity: ${activityId}`);
    }

    const loaded = await firstValueFrom(
      this.http.get<Omit<PoseReferenceActivity, keyof PoseReferenceActivitySummary> & Partial<PoseReferenceActivitySummary>>(
        this.toAbsoluteAssetPath(summary.file)
      )
    );
    return {
      ...summary,
      ...loaded,
    };
  }
}
