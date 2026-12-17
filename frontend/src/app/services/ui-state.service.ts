// frontend/src/app/services/ui-state.service.ts
import { Injectable, signal } from '@angular/core';

@Injectable({ providedIn: 'root' })
export class UiStateService {
  showFiltersPanel = signal(false);
  
  toggleFiltersPanel(): void {
    this.showFiltersPanel.update(v => !v);
  }
  
  closeFiltersPanel(): void {
    this.showFiltersPanel.set(false);
  }
  
  openFiltersPanel(): void {
    this.showFiltersPanel.set(true);
  }
}