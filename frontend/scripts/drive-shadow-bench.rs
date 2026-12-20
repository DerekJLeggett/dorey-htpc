//! Ground silhouettes only. Compiled by drive-shadow-bench.mjs for Chromium.
#![no_std]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const CAPACITY: usize = 65536;
#[no_mangle]
pub static mut INPUT: [f64; CAPACITY] = [0.; CAPACITY];
#[no_mangle]
pub static mut OUTPUT: [f64; CAPACITY * 4] = [0.; CAPACITY * 4];

// Each record is [point count, height, lon, lat, ...] including ring closure.
// SAFETY: single-threaded WASM instance, JS fills INPUT before each call.
#[no_mangle]
pub unsafe extern "C" fn project(len: usize, east: f64, north: f64, slope: f64, limit: f64) -> usize {
    assert!(len <= CAPACITY);
    let mut p = 0;
    let mut out = 0;
    while p < len {
        let n = INPUT[p] as usize;
        assert!(n >= 4 && n <= (len - p).saturating_sub(2) / 2);
        let reach = (INPUT[p + 1] / slope).min(limit);
        let (dx, dy) = (east * reach, north * reach);
        p += 2;
        let mut area = 0.;
        for i in 0..n - 1 {
            let j = p + i * 2;
            area += (INPUT[j] - INPUT[p]) * (INPUT[j + 3] - INPUT[j + 1])
                - (INPUT[j + 1] - INPUT[p + 1]) * (INPUT[j + 2] - INPUT[j]);
        }
        for i in 0..n - 1 {
            let j = p + i * 2;
            let (a, b) = if area < 0. { (j + 2, j) } else { (j, j + 2) };
            let (x, y, u, v) = (INPUT[a], INPUT[a + 1], INPUT[b], INPUT[b + 1]);
            if (u - x) * dy >= (v - y) * dx { continue; }
            OUTPUT[out..out + 8].copy_from_slice(&[x, y, u, v, u + dx, v + dy, x + dx, y + dy]);
            out += 8;
        }
        p += n * 2;
    }
    out
}
