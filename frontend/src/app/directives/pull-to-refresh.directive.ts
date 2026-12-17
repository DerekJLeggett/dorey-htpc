import { Directive, ElementRef, EventEmitter, Output, OnInit, OnDestroy, inject } from '@angular/core';

@Directive({
  selector: '[appPullToRefresh]',
  standalone: true
})
export class PullToRefreshDirective implements OnInit, OnDestroy {
  @Output() refresh = new EventEmitter<void>();
  
  private el = inject(ElementRef);
  private startY = 0;
  private currentY = 0;
  private pulling = false;
  private threshold = 80; // pixels to pull before triggering refresh
  private refreshing = false;
  
  private indicator: HTMLDivElement | null = null;
  
  private touchStartHandler = (e: TouchEvent) => this.onTouchStart(e);
  private touchMoveHandler = (e: TouchEvent) => this.onTouchMove(e);
  private touchEndHandler = () => this.onTouchEnd();
  
  ngOnInit() {
    // Only enable on touch devices
    if ('ontouchstart' in window) {
      this.createIndicator();
      const element = this.el.nativeElement;
      element.addEventListener('touchstart', this.touchStartHandler, { passive: false });
      element.addEventListener('touchmove', this.touchMoveHandler, { passive: false });
      element.addEventListener('touchend', this.touchEndHandler);
    }
  }
  
  ngOnDestroy() {
    const element = this.el.nativeElement;
    element.removeEventListener('touchstart', this.touchStartHandler);
    element.removeEventListener('touchmove', this.touchMoveHandler);
    element.removeEventListener('touchend', this.touchEndHandler);
    if (this.indicator) {
      this.indicator.remove();
    }
  }
  
  private createIndicator() {
    this.indicator = document.createElement('div');
    this.indicator.className = 'pull-to-refresh-indicator';
    this.indicator.innerHTML = `
      <div class="pull-to-refresh-spinner">
        <svg width="24" height="24" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2" fill="none" stroke-dasharray="60" stroke-dashoffset="60">
            <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite"/>
          </circle>
        </svg>
      </div>
    `;
    this.indicator.style.cssText = `
      position: absolute;
      top: -60px;
      left: 50%;
      transform: translateX(-50%);
      width: 40px;
      height: 40px;
      display: flex;
      align-items: center;
      justify-content: center;
      opacity: 0;
      transition: opacity 0.2s, top 0.2s;
      z-index: 1000;
      color: #007bff;
    `;
    
    const container = this.el.nativeElement;
    container.style.position = 'relative';
    container.insertBefore(this.indicator, container.firstChild);
  }
  
  private onTouchStart(e: TouchEvent) {
    // Only trigger if at top of scroll
    const scrollTop = this.el.nativeElement.scrollTop || window.pageYOffset || document.documentElement.scrollTop;
    if (scrollTop === 0 && !this.refreshing) {
      this.startY = e.touches[0].clientY;
      this.pulling = true;
    }
  }
  
  private onTouchMove(e: TouchEvent) {
    if (!this.pulling || this.refreshing) return;
    
    this.currentY = e.touches[0].clientY;
    const distance = this.currentY - this.startY;
    
    if (distance > 0) {
      e.preventDefault(); // Prevent default scroll behavior
      
      // Update indicator position and opacity
      if (this.indicator) {
        const progress = Math.min(distance / this.threshold, 1);
        this.indicator.style.opacity = String(progress);
        this.indicator.style.top = `${Math.min(distance - 60, 20)}px`;
        
        if (distance >= this.threshold) {
          this.indicator.style.transform = 'translateX(-50%) scale(1.1)';
        } else {
          this.indicator.style.transform = 'translateX(-50%) scale(1)';
        }
      }
    }
  }
  
  private onTouchEnd() {
    if (!this.pulling) return;
    
    const distance = this.currentY - this.startY;
    
    if (distance >= this.threshold && !this.refreshing) {
      this.triggerRefresh();
    } else {
      this.resetIndicator();
    }
    
    this.pulling = false;
    this.startY = 0;
    this.currentY = 0;
  }
  
  private triggerRefresh() {
    this.refreshing = true;
    
    if (this.indicator) {
      this.indicator.style.top = '10px';
      this.indicator.style.opacity = '1';
      this.indicator.querySelector('.pull-to-refresh-spinner')?.classList.add('spinning');
    }
    
    this.refresh.emit();
    
    // Auto-hide after 2 seconds
    setTimeout(() => {
      this.completeRefresh();
    }, 2000);
  }
  
  private completeRefresh() {
    this.refreshing = false;
    this.resetIndicator();
  }
  
  private resetIndicator() {
    if (this.indicator) {
      this.indicator.style.opacity = '0';
      this.indicator.style.top = '-60px';
      this.indicator.style.transform = 'translateX(-50%) scale(1)';
      this.indicator.querySelector('.pull-to-refresh-spinner')?.classList.remove('spinning');
    }
  }
}
