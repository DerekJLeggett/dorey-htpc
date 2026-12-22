// Run from frontend via DRIVE_SHADOW_BENCH=1 node scripts/drive-windows.mjs.
// Requires rustup target add wasm32-unknown-unknown. Nothing ships with the app.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

export async function benchmarkShadows(page, out) {
  const file = out + '/shadow.wasm';
  execFileSync('rustc', ['--edition=2021', '--target=wasm32-unknown-unknown', '--crate-type=cdylib',
    '-Cpanic=abort', '-Copt-level=3', '-Cstrip=symbols', 'scripts/drive-shadow-bench.rs', '-o', file]);
  const [binary, bundle] = await Promise.all([
    readFile(file),
    build({ entryPoints:['src/app/components/drive/building-shadows.ts'], bundle:true,
      format:'iife', globalName:'driveShadowBench', write:false }),
  ]);
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const report = await page.evaluate(async encoded => {
    const {instance} = await WebAssembly.instantiate(Uint8Array.from(atob(encoded), c=>c.charCodeAt(0)));
    const {INPUT, OUTPUT, memory, project} = instance.exports;
    const input = new Float64Array(memory.buffer, INPUT.value, 65536);
    const output = new Float64Array(memory.buffer, OUTPUT.value, 65536*4);
    const {shadowBuilder, SHADOW_REACH_M, SHADOW_RADIUS_M} = window.driveShadowBench;
    const drive = window.ng.getComponent(document.querySelector('app-drive'));
    const map = drive.cityMap;
    const layer = map.getLayer('building-3d');
    const features = map.querySourceFeatures(layer.source, {sourceLayer:layer.sourceLayer,
      filter:map.getFilter('drive-basemap-roofs') ?? undefined});
    const {lat,lng} = map.getCenter();
    const fixture = shadowBuilder(lat,'day');
    for (const f of features) fixture.add(f.geometry,f.properties);
    // Use the same local district as the game, excluding distant skyline tiles.
    const dy = SHADOW_RADIUS_M/111320, dx = dy/Math.cos(lat*Math.PI/180);
    const buildings = fixture.buildings.filter(({ring}) =>
      ring.some(([x])=>x>=lng-dx) && ring.some(([x])=>x<=lng+dx) &&
      ring.some(([,y])=>y>=lat-dy) && ring.some(([,y])=>y<=lat+dy));
    if (!buildings.length) throw Error('No skyline footprints');
    const pack = () => {
      let n = 0;
      for (const {ring,height} of buildings) {
        input[n++] = ring.length;
        input[n++] = height;
        for (const p of ring) { input[n++] = p[0]; input[n++] = p[1]; }
      }
      if (n>input.length) throw Error('Fixture exceeds WASM capacity');
      return n;
    };
    const length = pack();
    return ['day','dusk'].map(hour => {
      const js = shadowBuilder(lat,hour);
      const baseline = () => {
        js.quads.length = 0;
        for (const b of buildings) js.projectRing(b.ring,b.height);
        return js.quads;
      };
      const kernel = () => project(length,js.east,js.north,js.slope,SHADOW_REACH_M);
      const wasm = () => {
        pack();
        const n = kernel();
        const quads = [];
        for (let i=0;i<n;i+=8) {
          quads.push([[output[i],output[i+1]],[output[i+2],output[i+3]],
            [output[i+4],output[i+5]],[output[i+6],output[i+7]]]);
        }
        return quads;
      };
      const expected = baseline().flat(2), actual = wasm().flat(2);
      if (!expected.length || expected.length!==actual.length ||
          !expected.every((v,i)=>Math.abs(v-actual[i])<1e-10)) throw Error('Shadow result mismatch');
      const jobs = [baseline,kernel,wasm];
      const samples = jobs.map(()=>[]);
      for (let round=0;round<24;round++) {
        for (let i=0;i<jobs.length;i++) {
          const k=(round+i)%jobs.length;
          const start=performance.now();
          for (let j=0;j<40;j++) jobs[k]();
          if (round>=3) samples[k].push((performance.now()-start)/40);
        }
      }
      const [jsMs,kernelMs,wasmTotalMs] = samples.map(batch=>+batch.sort((a,b)=>a-b)[10].toFixed(4));
      return {hour,buildings:buildings.length,quads:expected.length/8,jsMs,kernelMs,wasmTotalMs};
    });
  },binary.toString('base64'));
  console.log('Ground projection medians', report);
}
