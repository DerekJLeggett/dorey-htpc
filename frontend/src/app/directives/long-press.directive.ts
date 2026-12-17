import { Directive, ElementRef, EventEmitter, Output, OnInit, OnDestroy, Input, inject } from '@angular/core';

@Directive({
  selector: '[appLongPress]',
  standalone: true
})
export class LongPressDirective implements OnInit, OnDestroy {
  @Output() longPress = new EventEmitter<void>();
  @Input() longPressDuration = 500; // milliseconds
  
  private el = inject(ElementRef);
  private hammerManager: HammerManager | null = null;
  
  ngOnInit() {
    if (typeof window !== 'undefined' && 'Hammer' in window) {
      const Hammer = (window as any).Hammer;
      this.hammerManager = new Hammer(this.el.nativeElement);
      
      if (this.hammerManager) {
        // Configure press recognizer
        this.hammerManager.get('press').set({
          time: this.longPressDuration
        });
        
        this.hammerManager.on('press', () => {
          this.longPress.emit();
          
          // Add visual feedback
          const element = this.el.nativeElement;
          element.classList.add('long-pressed');
          setTimeout(() => element.classList.remove('long-pressed'), 200);
        });
      }
    }
  }
  
  ngOnDestroy() {
    if (this.hammerManager) {
      this.hammerManager.destroy();
    }
  }
}
