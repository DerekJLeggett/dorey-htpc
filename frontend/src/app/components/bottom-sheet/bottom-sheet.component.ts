import { Component, OnInit, OnDestroy, HostListener, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { BottomSheetService, BottomSheetConfig } from '../../services/bottom-sheet.service';

@Component({
  selector: 'app-bottom-sheet',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (isOpen()) {
      <div class="bottom-sheet-backdrop" 
           [class.visible]="isAnimating()"
           (click)="close()"></div>
      
      <div class="bottom-sheet" 
           [class.open]="isAnimating()"
           [style.height.px]="config()?.height || 'auto'">
        
        <!-- Handle bar for swipe indication -->
        <div class="bottom-sheet-handle"></div>
        
        <!-- Header -->
        @if (config()?.title) {
          <div class="bottom-sheet-header">
            <h3 class="bottom-sheet-title">{{ config()?.title }}</h3>
            @if (config()?.showCloseButton) {
              <button class="bottom-sheet-close" 
                      (click)="close()"
                      aria-label="Close">
                <i class="fa fa-times" aria-hidden="true"></i>
              </button>
            }
          </div>
        }
        
        <!-- Content -->
        <div class="bottom-sheet-content" 
             [class.with-header]="config()?.title"
             [class.scrollable]="config()?.scrollable">
          
          @if (config()?.items && (config()!.items?.length ?? 0) > 0) {
            <!-- Menu items -->
            <div class="bottom-sheet-menu">
              @for (item of config()!.items; track item.id) {
                <button class="bottom-sheet-menu-item"
                        [class.destructive]="item.destructive"
                        (click)="onItemClick(item)">
                  @if (item.icon) {
                    <i class="fa fa-{{ item.icon }}" aria-hidden="true"></i>
                  }
                  <span>{{ item.label }}</span>
                </button>
              }
            </div>
          } @else if (config()?.component) {
            <!-- Custom component placeholder -->
            <div class="bottom-sheet-custom-content">
              <!-- Component will be dynamically inserted here -->
            </div>
          }
        </div>
      </div>
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [`
    :host {
      display: contents;
    }

    .bottom-sheet-backdrop {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: rgba(0, 0, 0, 0.5);
      z-index: 9998;
      opacity: 0;
      transition: opacity 0.3s ease;
    }

    .bottom-sheet-backdrop.visible {
      opacity: 1;
    }

    .bottom-sheet {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      background: var(--card-bg, #fff);
      border-radius: 16px 16px 0 0;
      box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.15);
      z-index: 9999;
      transform: translateY(100%);
      transition: transform 0.3s cubic-bezier(0.32, 0.72, 0, 1);
      max-height: 90vh;
      display: flex;
      flex-direction: column;
    }

    .bottom-sheet.open {
      transform: translateY(0);
    }

    .bottom-sheet-handle {
      width: 36px;
      height: 4px;
      background: var(--border-color, #ddd);
      border-radius: 2px;
      margin: 12px auto 8px;
      flex-shrink: 0;
    }

    .bottom-sheet-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 20px;
      border-bottom: 1px solid var(--border-color, #eee);
      flex-shrink: 0;
    }

    .bottom-sheet-title {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
      color: var(--text-primary, #212529);
    }

    .bottom-sheet-close {
      background: none;
      border: none;
      font-size: 24px;
      color: var(--text-secondary, #6c757d);
      cursor: pointer;
      padding: 4px 8px;
      min-width: 44px;
      min-height: 44px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 8px;
      transition: background 0.2s;
    }

    .bottom-sheet-close:hover {
      background: var(--bg-secondary, #f8f9fa);
    }

    .bottom-sheet-content {
      flex: 1;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
    }

    .bottom-sheet-content.with-header {
      padding: 0;
    }

    .bottom-sheet-content.scrollable {
      max-height: calc(90vh - 120px);
    }

    .bottom-sheet-menu {
      padding: 8px 0;
    }

    .bottom-sheet-menu-item {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 16px;
      padding: 16px 20px;
      border: none;
      background: transparent;
      color: var(--text-primary, #212529);
      font-size: 16px;
      text-align: left;
      cursor: pointer;
      transition: background 0.2s;
      min-height: 56px;
    }

    .bottom-sheet-menu-item:hover,
    .bottom-sheet-menu-item:active {
      background: var(--bg-secondary, #f8f9fa);
    }

    .bottom-sheet-menu-item.destructive {
      color: #dc3545;
    }

    .bottom-sheet-menu-item i {
      font-size: 20px;
      width: 24px;
      flex-shrink: 0;
    }

    .bottom-sheet-custom-content {
      padding: 20px;
    }

    /* Safe area support for devices with notches */
    @supports (padding: env(safe-area-inset-bottom)) {
      .bottom-sheet {
        padding-bottom: env(safe-area-inset-bottom);
      }
    }

    /* Improved scrolling on iOS */
    .bottom-sheet-content::-webkit-scrollbar {
      display: none;
    }

    /* Dark mode support */
    @media (prefers-color-scheme: dark) {
      .bottom-sheet {
        background: var(--card-bg, #252525);
      }
      
      .bottom-sheet-handle {
        background: var(--border-color, #404040);
      }
    }
  `]
})
export class BottomSheetComponent implements OnInit, OnDestroy {
  private bottomSheetService = inject(BottomSheetService);
  
  isOpen = signal(false);
  isAnimating = signal(false);
  config = signal<BottomSheetConfig | null>(null);
  
  private startY = 0;
  private currentY = 0;
  private isDragging = false;
  
  ngOnInit() {
    this.bottomSheetService.isOpen$.subscribe(open => {
      if (open) {
        this.open();
      } else {
        this.close();
      }
    });
    
    this.bottomSheetService.config$.subscribe(config => {
      this.config.set(config);
    });
  }
  
  ngOnDestroy() {
    // Clean up subscriptions handled by Angular
  }
  
  private open() {
    this.isOpen.set(true);
    // Trigger animation after DOM update
    setTimeout(() => this.isAnimating.set(true), 10);
    
    // Prevent body scroll on mobile
    document.body.style.overflow = 'hidden';
  }
  
  close() {
    if (!this.isOpen()) return;
    
    this.isAnimating.set(false);
    
    // Wait for animation to complete
    setTimeout(() => {
      this.isOpen.set(false);
      document.body.style.overflow = '';
      this.bottomSheetService.close();
    }, 300);
  }
  
  onItemClick(item: any) {
    if (item.action) {
      item.action();
    }
    
    if (item.closeOnClick !== false) {
      this.close();
    }
  }
  
  @HostListener('document:keydown.escape')
  onEscapeKey() {
    if (this.config()?.dismissible !== false) {
      this.close();
    }
  }
  
  // Swipe down to dismiss
  @HostListener('touchstart', ['$event'])
  onTouchStart(event: TouchEvent) {
    const target = event.target as HTMLElement;
    if (target.closest('.bottom-sheet-handle') || target.closest('.bottom-sheet-header')) {
      this.startY = event.touches[0].clientY;
      this.isDragging = true;
    }
  }
  
  @HostListener('touchmove', ['$event'])
  onTouchMove(event: TouchEvent) {
    if (!this.isDragging) return;
    
    this.currentY = event.touches[0].clientY;
    const deltaY = this.currentY - this.startY;
    
    if (deltaY > 0) {
      // Only allow dragging down
      const sheet = document.querySelector('.bottom-sheet') as HTMLElement;
      if (sheet) {
        sheet.style.transform = `translateY(${deltaY}px)`;
      }
    }
  }
  
  @HostListener('touchend')
  onTouchEnd() {
    if (!this.isDragging) return;
    
    const deltaY = this.currentY - this.startY;
    const sheet = document.querySelector('.bottom-sheet') as HTMLElement;
    
    if (deltaY > 100 && this.config()?.dismissible !== false) {
      // Dismiss if dragged down more than 100px
      this.close();
    } else if (sheet) {
      // Snap back to original position
      sheet.style.transform = '';
    }
    
    this.isDragging = false;
    this.startY = 0;
    this.currentY = 0;
  }
}
