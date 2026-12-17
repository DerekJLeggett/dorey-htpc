import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

export interface BottomSheetMenuItem {
  id: string;
  label: string;
  icon?: string;
  action?: () => void;
  destructive?: boolean;
  closeOnClick?: boolean;
}

export interface BottomSheetConfig {
  title?: string;
  items?: BottomSheetMenuItem[];
  component?: any; // For custom component content
  height?: number | 'auto';
  showCloseButton?: boolean;
  dismissible?: boolean; // Can close by clicking backdrop or swiping
  scrollable?: boolean;
}

@Injectable({
  providedIn: 'root'
})
export class BottomSheetService {
  private isOpenSubject = new BehaviorSubject<boolean>(false);
  private configSubject = new BehaviorSubject<BottomSheetConfig | null>(null);
  
  isOpen$ = this.isOpenSubject.asObservable();
  config$ = this.configSubject.asObservable();
  
  /**
   * Open bottom sheet with menu items or custom content
   */
  open(config: BottomSheetConfig): void {
    this.configSubject.next({
      showCloseButton: true,
      dismissible: true,
      scrollable: true,
      height: 'auto',
      ...config
    });
    this.isOpenSubject.next(true);
  }
  
  /**
   * Open bottom sheet with simple menu items
   */
  openMenu(title: string, items: BottomSheetMenuItem[]): void {
    this.open({ title, items });
  }
  
  /**
   * Close bottom sheet
   */
  close(): void {
    this.isOpenSubject.next(false);
    // Clear config after animation
    setTimeout(() => this.configSubject.next(null), 300);
  }
  
  /**
   * Check if bottom sheet is currently open
   */
  isOpen(): boolean {
    return this.isOpenSubject.value;
  }
}
