import { AfterViewInit, Directive, ElementRef, inject, OnDestroy } from '@angular/core';

/** Keep the D-pad on a newly opened panel and return to its trigger on dismissal. */
@Directive({ selector: '[appRemoteDialog]', standalone: true })
export class RemoteDialogDirective implements AfterViewInit, OnDestroy {
  private readonly panel = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  ngAfterViewInit(): void {
    if (!this.panel.contains(document.activeElement)) {
      this.panel.querySelector<HTMLElement>('button[aria-label^="Close"]:not(:disabled), .modal-close-btn')
        ?.focus({ preventScroll: true });
    }
  }

  ngOnDestroy(): void {
    const trigger = this.trigger;
    // Wait until Angular removes the panel. A new dialog or a route change
    // may already own focus by then.
    queueMicrotask(() => {
      if (trigger?.isConnected && document.activeElement === document.body) {
        trigger.focus({ preventScroll: true });
      }
    });
  }
}
