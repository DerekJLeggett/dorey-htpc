import { Directive, ElementRef, EventEmitter, Output, OnInit, OnDestroy, Input, inject } from '@angular/core';

export interface SwipeEvent {
  direction: 'left' | 'right' | 'up' | 'down';
  velocity: number;
  distance: number;
}

@Directive({
  selector: '[appSwipe]',
  standalone: true
})
export class SwipeDirective implements OnInit, OnDestroy {
  @Output() swipeLeft = new EventEmitter<SwipeEvent>();
  @Output() swipeRight = new EventEmitter<SwipeEvent>();
  @Output() swipeUp = new EventEmitter<SwipeEvent>();
  @Output() swipeDown = new EventEmitter<SwipeEvent>();
  @Output() swipe = new EventEmitter<SwipeEvent>();
  
  @Input() swipeThreshold = 50; // minimum distance in pixels
  @Input() swipeVelocityThreshold = 0.3; // minimum velocity
  
  private el = inject(ElementRef);
  private hammerManager: HammerManager | null = null;
  
  ngOnInit() {
    if (typeof window !== 'undefined' && 'Hammer' in window) {
      const Hammer = (window as any).Hammer;
      this.hammerManager = new Hammer(this.el.nativeElement);
      
      if (this.hammerManager) {
        // Configure swipe recognizer
        this.hammerManager.get('swipe').set({
          direction: Hammer.DIRECTION_ALL,
          threshold: this.swipeThreshold,
          velocity: this.swipeVelocityThreshold
        });
        
        // Listen for swipe events
        this.hammerManager.on('swipeleft', (ev: any) => this.onSwipe(ev, 'left'));
        this.hammerManager.on('swiperight', (ev: any) => this.onSwipe(ev, 'right'));
        this.hammerManager.on('swipeup', (ev: any) => this.onSwipe(ev, 'up'));
        this.hammerManager.on('swipedown', (ev: any) => this.onSwipe(ev, 'down'));
      }
    }
  }
  
  ngOnDestroy() {
    if (this.hammerManager) {
      this.hammerManager.destroy();
    }
  }
  
  private onSwipe(event: any, direction: 'left' | 'right' | 'up' | 'down') {
    const swipeEvent: SwipeEvent = {
      direction,
      velocity: event.velocity,
      distance: event.distance
    };
    
    this.swipe.emit(swipeEvent);
    
    switch (direction) {
      case 'left':
        this.swipeLeft.emit(swipeEvent);
        break;
      case 'right':
        this.swipeRight.emit(swipeEvent);
        break;
      case 'up':
        this.swipeUp.emit(swipeEvent);
        break;
      case 'down':
        this.swipeDown.emit(swipeEvent);
        break;
    }
  }
}
