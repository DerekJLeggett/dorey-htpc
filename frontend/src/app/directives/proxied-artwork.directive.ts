import { Directive, ElementRef, Input, inject } from '@angular/core';
import { ArtworkProxyService } from '../services/artwork-proxy.service';

/**
 * Route an `<img>` src / `<video>` poster through the cookie-free artwork
 * funnel (see ArtworkProxyService). Replace `[src]` with `[proxiedArtwork]`
 * (`[attr.poster]` with `[proxiedArtwork]`); everything else on the element
 * (alt, loading, error handlers) keeps working.
 *
 * Non-native shells (LAN browser, plain web) set the src exactly as before —
 * the LAN shim rewrites cross-origin <img> property sets to /__lan/proxy
 * there, so no double-funnel.
 */
@Directive({
  selector: 'img[proxiedArtwork], video[proxiedArtwork]',
  standalone: true,
})
export class ProxiedArtworkDirective {
  private el = inject<ElementRef<HTMLImageElement & HTMLVideoElement>>(ElementRef);
  private artwork = inject(ArtworkProxyService);
  private lastUrl: string | null | undefined;
  private token = 0;

  @Input() set proxiedArtwork(url: string | null | undefined) {
    if (url === this.lastUrl) return;
    this.lastUrl = url;
    const el = this.el.nativeElement;
    if (!url) {
      el.removeAttribute('src');
      el.removeAttribute('poster');
      return;
    }
    const token = ++this.token;
    void this.artwork.resolve(url).then((src) => {
      if (token !== this.token || !src) return; // superseded or unresolvable
      if (el.tagName === 'VIDEO') {
        el.setAttribute('poster', src);
      } else {
        // Property set (not setAttribute) so the LAN shim's src interception
        // still sees it and rewrites to /__lan/proxy on LAN clients.
        el.src = src;
      }
    });
  }
}
