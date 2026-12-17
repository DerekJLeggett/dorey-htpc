import { TestBed } from '@angular/core/testing';

import { RemoteQrComponent } from './remote-qr.component';

function render(url: string) {
  // Two renders in one test (short vs long address) must not collide with the
  // already-instantiated module.
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [RemoteQrComponent] });
  const fixture = TestBed.createComponent(RemoteQrComponent);
  fixture.componentRef.setInput('url', url);
  fixture.detectChanges();
  return fixture;
}

describe('RemoteQrComponent', () => {
  it('draws the code as one path inside a quiet zone', () => {
    const fixture = render('http://192.0.2.107:8780/remote');
    const svg: SVGElement = fixture.nativeElement.querySelector('svg');
    expect(svg).toBeTruthy();

    const path = svg.querySelector('path');
    expect(path).toBeTruthy();
    const d = path!.getAttribute('d') ?? '';
    expect(d.startsWith('M')).toBe(true);
    // Modules are unit squares: every subpath is a 1x1 box.
    const squares = d.match(/M\d+ \d+h1v1h-1z/g) ?? [];
    expect(squares.length).toBeGreaterThan(50);

    // The viewBox includes four modules of quiet zone on each side, which is
    // what a scanner needs (the CSS promises it too). A QR side is 21 modules
    // on the smallest version and grows by 4 per version.
    const [, , width, height] = (svg.getAttribute('viewBox') ?? '').split(' ').map(Number);
    expect(width).toBe(height);
    const modules = width - 8;
    expect(modules).toBeGreaterThanOrEqual(21);
    expect((modules - 21) % 4).toBe(0);
    // Every dark module sits inside the quiet zone.
    for (const square of squares) {
      const [, x, y] = square.match(/M(\d+) (\d+)/)!;
      expect(Number(x)).toBeGreaterThanOrEqual(4);
      expect(Number(y)).toBeGreaterThanOrEqual(4);
    }
  });

  it('is deterministic, so the same address always looks the same', () => {
    const first = render('http://192.0.2.107:8780/remote');
    const firstPath = first.nativeElement.querySelector('path').getAttribute('d');
    const second = render('http://192.0.2.107:8780/remote');
    const secondPath = second.nativeElement.querySelector('path').getAttribute('d');
    expect(secondPath).toBe(firstPath);
  });

  it('grows with a longer address', () => {
    const short = render('http://a:1/remote');
    const long = render(
      'http://a-very-long-hostname-for-the-kiosk-box.example.lan:8780/remote?x=1',
    );
    const shortView = short.nativeElement.querySelector('svg').getAttribute('viewBox');
    const longView = long.nativeElement.querySelector('svg').getAttribute('viewBox');
    expect(shortView).not.toBe(longView);
  });

  it('labels the code for a screen reader', () => {
    const fixture = render('http://192.0.2.107:8780/remote');
    const svg: SVGElement = fixture.nativeElement.querySelector('svg');
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toContain('192.0.2.107');
  });
});
