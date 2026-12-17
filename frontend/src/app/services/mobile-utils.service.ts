import { Injectable } from '@angular/core';

@Injectable({
  providedIn: 'root'
})
export class MobileUtilsService {
  private _isMobile: boolean;
  private _isIOS: boolean;
  private _isAndroid: boolean;
  private _isTouchDevice: boolean;
  
  constructor() {
    this._isMobile = this.detectMobile();
    this._isIOS = this.detectIOS();
    this._isAndroid = this.detectAndroid();
    this._isTouchDevice = this.detectTouch();
  }
  
  get isMobile(): boolean {
    return this._isMobile;
  }
  
  get isIOS(): boolean {
    return this._isIOS;
  }
  
  get isAndroid(): boolean {
    return this._isAndroid;
  }
  
  get isTouchDevice(): boolean {
    return this._isTouchDevice;
  }
  
  private detectMobile(): boolean {
    if (typeof window === 'undefined') return false;
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
           window.innerWidth <= 768;
  }
  
  private detectIOS(): boolean {
    if (typeof window === 'undefined') return false;
    return /iPad|iPhone|iPod/.test(navigator.userAgent) && !(window as any).MSStream;
  }
  
  private detectAndroid(): boolean {
    if (typeof window === 'undefined') return false;
    return /Android/i.test(navigator.userAgent);
  }
  
  private detectTouch(): boolean {
    if (typeof window === 'undefined') return false;
    return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  }
  
  /**
   * Trigger haptic feedback on supported devices
   */
  hapticFeedback(style: 'light' | 'medium' | 'heavy' = 'medium'): void {
    if (typeof window === 'undefined') return;
    
    // iOS Haptic Engine (requires user gesture context)
    if (this._isIOS && (navigator as any).vibrate) {
      const patterns = {
        light: [10],
        medium: [20],
        heavy: [30]
      };
      (navigator as any).vibrate(patterns[style]);
    }
    
    // Android Vibration API
    if (this._isAndroid && navigator.vibrate) {
      const patterns = {
        light: 10,
        medium: 20,
        heavy: 40
      };
      navigator.vibrate(patterns[style]);
    }
  }
  
  /**
   * Request fullscreen mode (useful for immersive experiences)
   */
  requestFullscreen(element?: HTMLElement): Promise<void> {
    if (typeof document === 'undefined') return Promise.reject('No document');
    
    const elem = element || document.documentElement;
    
    if (elem.requestFullscreen) {
      return elem.requestFullscreen();
    } else if ((elem as any).webkitRequestFullscreen) {
      return (elem as any).webkitRequestFullscreen();
    } else if ((elem as any).mozRequestFullScreen) {
      return (elem as any).mozRequestFullScreen();
    } else if ((elem as any).msRequestFullscreen) {
      return (elem as any).msRequestFullscreen();
    }
    
    return Promise.reject('Fullscreen not supported');
  }
  
  /**
   * Exit fullscreen mode
   */
  exitFullscreen(): Promise<void> {
    if (typeof document === 'undefined') return Promise.reject('No document');
    
    if (document.exitFullscreen) {
      return document.exitFullscreen();
    } else if ((document as any).webkitExitFullscreen) {
      return (document as any).webkitExitFullscreen();
    } else if ((document as any).mozCancelFullScreen) {
      return (document as any).mozCancelFullScreen();
    } else if ((document as any).msExitFullscreen) {
      return (document as any).msExitFullscreen();
    }
    
    return Promise.reject('Exit fullscreen not supported');
  }
  
  /**
   * Check if device is in standalone mode (PWA)
   */
  isStandalone(): boolean {
    if (typeof window === 'undefined') return false;
    return (window.matchMedia('(display-mode: standalone)').matches) ||
           ((window.navigator as any).standalone === true);
  }
  
  /**
   * Get safe area insets (for notched devices)
   */
  getSafeAreaInsets(): { top: number; right: number; bottom: number; left: number } {
    if (typeof window === 'undefined' || typeof getComputedStyle === 'undefined') {
      return { top: 0, right: 0, bottom: 0, left: 0 };
    }
    
    const style = getComputedStyle(document.documentElement);
    
    return {
      top: parseInt(style.getPropertyValue('env(safe-area-inset-top)') || '0', 10),
      right: parseInt(style.getPropertyValue('env(safe-area-inset-right)') || '0', 10),
      bottom: parseInt(style.getPropertyValue('env(safe-area-inset-bottom)') || '0', 10),
      left: parseInt(style.getPropertyValue('env(safe-area-inset-left)') || '0', 10)
    };
  }
  
  /**
   * Share content using native share dialog (Web Share API)
   */
  async share(data: { title?: string; text?: string; url?: string }): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.share) {
      throw new Error('Web Share API not supported');
    }
    
    try {
      await navigator.share(data);
    } catch (error) {
      if ((error as Error).name !== 'AbortError') {
        throw error;
      }
    }
  }
  
  /**
   * Check if Web Share API is supported
   */canShare(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.share;
  }
  
  /**
   * Prevent pull-to-refresh on specific elements
   */
  disablePullToRefresh(element: HTMLElement): void {
    if (typeof window === 'undefined') return;
    
    element.addEventListener('touchstart', (e) => {
      const scrollY = window.scrollY || window.pageYOffset;
      if (scrollY === 0) {
        e.preventDefault();
      }
    }, { passive: false });
  }
  
  /**
   * Get device orientation
   */
  getOrientation(): 'portrait' | 'landscape' {
    if (typeof window === 'undefined') return 'portrait';
    return window.innerHeight > window.innerWidth ? 'portrait' : 'landscape';
  }
}
