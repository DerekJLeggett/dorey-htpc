// Run with the Angular dev server listening on 127.0.0.1:4287.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const port = 33000 + process.pid % 9000;
const room = spawn(fileURLToPath(new URL('../src-tauri/target/debug/room.exe', import.meta.url)), [], {
  windowsHide: true,
  env: { ...process.env, THEDOREY_MULTIPLAYER_PORT: String(port), THEDOREY_MULTIPLAYER_BIND: '127.0.0.1' },
});
const browsers = [];
const pages = [];
const out = 'test-results/drive-windows';
const latest = [];
const impacts = [new Set(), new Set()];
const walls = [0, 0];
const brakes = [0, 0];
const failures = new Set();
const simulateLoss = process.env.DRIVE_TEST_RETRY === '1';
let dropped = 0, recovered = 0;
const capture = async label => Promise.all(pages.map(async (page, i) => {
  console.log(label, i, await page.locator('.drive-stage').getAttribute('data-renderer'),
    JSON.stringify(latest[i]?.map(p => [p.name,p.speedMph.toFixed(1),p.bearing.toFixed(1),p.lat,p.lon])));
  await page.screenshot({ path: out + '/' + label + i + '.jpg', quality: 85, timeout: 15000 });
}));
try {
  await mkdir(out, {recursive:true});
  await Promise.all([0,1].map(async i => {
    const browser = await chromium.launch({headless:false,args:[
      '--window-position=' + (i * 850) + ',0','--window-size=860,780',
      '--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding',
    ]});
    browsers.push(browser);
    const page = await browser.newPage({viewport:{width:840,height:660}});
    if (process.env.DRIVE_PROFILE) await page.addInitScript(() => { window.profileDrive = true; });
    pages[i] = page;
    if (simulateLoss && i === 0) {
      // Interrupt the first wave of downtown Phoenix vector tile requests.
      // Subsequent requests go through to the live provider unmodified.
      const n = 2 ** 14;
      const x = Math.floor((180-112.07384)/360*n);
      const y = Math.floor((1-Math.asinh(Math.tan(33.4484*Math.PI/180))/Math.PI)*n/2);
      const tile = new RegExp('tiles[.]openfreemap[.]org/.*/14/'+x+'/'+y+'(?:[.?]|$)');
      let first = 0;
      await page.route(tile, route => {
        first ||= Date.now();
        if (Date.now()-first > 300) return route.continue();
        dropped++;
        return route.fulfill({status:503,headers:{'access-control-allow-origin':'*'},body:'Temporary outage'});
      });
      page.on('response', response => {
        if (tile.test(response.url()) && response.ok()) recovered++;
      });
    }
    page.on('pageerror', e => failures.add(e.message.slice(0,180)));
    page.on('console', msg => {
      if (msg.type() === 'error') failures.add(msg.location().url + ' ' + msg.text().slice(0,250));
      if (/shader|WebGL: INVALID|map failed/i.test(msg.text())) failures.add(msg.text().slice(0,180));
    });
    page.on('requestfailed', r => failures.add(new URL(r.url()).host + ' ' + r.failure().errorText));
    page.on('websocket', ws => {
      if (!ws.url().includes(':'+port)) return;
      ws.on('framesent', ({payload}) => {
        const frame = JSON.parse(payload);
        if (frame.wallContact) walls[i]++;
        if (frame.brake) brakes[i]++;
      });
      ws.on('framereceived', ({payload}) => {
        const data = JSON.parse(payload);
        if (data.players) {
          latest[i] = data.players;
          if (data.players.some(p => p.impactMps > 1)) impacts[i].add(data.tick);
        }
      });
    });
    await page.addInitScript(({i, hour}) => {
      sessionStorage.setItem('thedorey.guest', String(21+i));
      localStorage.setItem('thedorey.drive.time', hour);
      const points = Array.from({length:101},(_,k)=>({lat:33.4484+k*10/111320,lon:-112.07384}));
      localStorage.setItem('thedorey.drive.roads', JSON.stringify([{
        key:'33.448,-112.074',atMs:Date.now(),road:{name:'Central Ave',highway:'primary',points,
          distanceM:1000,segments:[{fromM:0,name:'Central Ave',highway:'primary'}],startDistanceM:0},
      }]));
    }, {i, hour: i === 0 ? 'day' : process.env.DRIVE_TEST_HOUR ?? 'dusk'});
    await page.goto('http://127.0.0.1:4287/drive?room=ws://127.0.0.1:'+port+'/',{waitUntil:'domcontentloaded'});
    await page.locator('#drive-start-melee-drive').waitFor({timeout:15000});
  }));
  for (const page of pages) {
    await page.evaluate(() => { window.driveStartedAt = performance.now(); });
    await page.locator('#drive-start-melee-drive').dispatchEvent('click');
    await page.locator('#drive-hud').waitFor({timeout:15000});
  }
  // The steep hood camera can put the visible walls outside the ground
  // query rectangle. Check actual facade detail above the horizon instead.
  const checkSkyline = async page => {
    await page.waitForFunction(() => {
      const map = window.ng.getComponent(document.querySelector('app-drive'))?.cityMap;
      return map?.getLayer('building-3d')?.source === 'drive-skyline' &&
        map.getLayer('drive-building-shadows') && map.hasImage('drive-facade-glass') &&
        map.hasImage('drive-facade-brick');
    }, null, {timeout: 15000, polling: 400});
    for (let attempt = 0; attempt < 12; attempt++) {
      await wait(500);
      const shot = await page.screenshot({clip:{x:190,y:120,width:145,height:95}});
      const detail = await page.evaluate(async base64 => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + base64;
        await image.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(image,0,0);
        const pixels = ctx.getImageData(0,0,145,95).data;
        let edges = 0;
        for (let i=4;i<pixels.length;i+=4) if (Math.abs(pixels[i]-pixels[i-4]) > 8) edges++;
        const drive = window.ng.getComponent(document.querySelector('app-drive'));
        const canvas = drive.cityMap.getSource('drive-building-shadows').getCanvas();
        const shadow = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some(v => v > 0);
        return {hour: drive.timeOfDay(), shadow, edges, loadMs: Math.round(performance.now()-window.driveStartedAt)};
      }, shot.toString('base64'));
      if (attempt === 11) console.log('Final skyline sample',detail);
      if (detail.edges > 650 && detail.shadow) {
        console.log('Architecture',detail);
        return;
      }
    }
    throw Error('Missing Phoenix skyline or cast shadows');
  };
  await Promise.all(pages.map(checkSkyline));
  for (const page of pages) {
    const stats = await page.evaluate(() => window.ng.getComponent(document.querySelector('app-drive')).meshOptimizer.stats);
    console.log('Meshoptimizer', stats);
    assert.ok(stats.vehicleTriangles > 0 && stats.buildingTriangles > 0, 'Expected optimized building and vehicle meshes');
  }
  await capture('start');
  if (process.env.DRIVE_SHADOW_BENCH === '1') {
    const {benchmarkShadows} = await import('./drive-shadow-bench.mjs');
    await benchmarkShadows(pages[0],out);
  }
  await Promise.all(pages.map(page => page.evaluate(() => {
    const drive = window.ng.getComponent(document.querySelector('app-drive'));
    const map = drive.cityMap;
    const layer = map.getLayer('building-3d');
    const features = map.querySourceFeatures(layer.source, {sourceLayer:layer.sourceLayer});
    const distances = features.map(f => {
      const p = f.geometry.type === 'Polygon' ? f.geometry.coordinates[0][0] : f.geometry.coordinates[0][0][0];
      return (p[1]-33.4484)*111320;
    });
    const frames = [];
    const highway = [];
    const renders = [];
    const continuous = [];
    const speedIntervals = [];
    let previousHighway = false;
    let resets = 0;
    let previousLat;
    let measuring = false;
    let switchMs = 0, lastSwitch = -Infinity, lastReset = -Infinity;
    const switches = [], transitionFrames = [], resetFrames = [];
    const startHour = drive.timeOfDay();
    const preloadedPalettes = drive.palettes.size;
    const phases = {day: [0,0], dusk: [0,0]};
    window.startHighwayTiming = interval => { measuring = true; switchMs = interval; };
    window.stopHighwayTiming = () => { measuring = false; };
    const costs = {};
    const stalls = [];
    if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
      new PerformanceObserver(list => {
        for (const frame of list.getEntries()) {
          if (frame.duration < 100 || !measuring || drive.speed() < 85) continue;
          const script = [...frame.scripts].sort((a,b)=>b.duration-a.duration)[0];
          stalls.push([Math.round(frame.duration),script?.sourceFunctionName,script?.invoker,
            script?.sourceURL?.split('/').pop(),script?.sourceCharPosition,script?.duration,
            frame.renderStart-frame.startTime,frame.styleAndLayoutStart-frame.startTime]);
        }
      }).observe({type:'long-animation-frame'});
    }
    if (window.profileDrive) {
      const draw = map.painter.renderLayer;
      map.painter.renderLayer = function(...args) {
        const start = performance.now();
        try { return draw.apply(this,args); }
        finally { (costs['layer/'+args[2].id] ??= []).push(performance.now()-start); }
      };
      const query = map.querySourceFeatures;
      map.querySourceFeatures = function(id, options) {
        const features = query.call(this,id,options);
        const start = performance.now();
        const iterate = features[Symbol.iterator].bind(features);
        features[Symbol.iterator] = function*() {
          yield* iterate();
          (costs['decode/'+id] ??= []).push(performance.now()-start);
        };
        return features;
      };
      for (const [target, names] of [[drive, ['layoutWorld','wallsNear','drawBuildingShadows','installLighting','renderVehicleModels','paintMultiplayer']], [map, ['_render','jumpTo','querySourceFeatures']], [map.style, ['_updateSources','_updatePlacement','update']], [map.painter, ['render']]]) {
        for (const name of names) {
          const method = target[name];
          if (typeof method !== 'function') continue;
          const samples = costs[name] = [];
          target[name] = function(...args) {
            const start = performance.now();
            try { return method.apply(this,args); }
            finally { samples.push(performance.now()-start); }
          };
        }
      }
    }
    const rendered = () => {
      if (!measuring) return;
      const highwaySpeed = drive.speed() >= 85;
      if (!continuous.length && !highwaySpeed) return;
      const now = performance.now();
      continuous.push(now);
      const lat = drive.selfTrack.latest()?.lat ?? map.getCenter().lat;
      if (previousLat - lat > .005) { resets++; lastReset = now; }
      previousLat = lat;
      const delta = now - continuous.at(-2);
      const phase = phases[drive.timeOfDay()];
      if (phase && delta > 0) { phase[0]++; phase[1] += delta; }
      if (now-lastSwitch < 1500) transitionFrames.push(delta);
      if (now-lastReset < 1500) resetFrames.push(delta);
      if (highwaySpeed) {
        if (previousHighway) speedIntervals.push(now-renders.at(-1));
        renders.push(now);
      }
      previousHighway = highwaySpeed;
    };
    map.on('render',rendered);
    let minRatio = map.getPixelRatio();
    let last = 0;
    const tick = t => {
      if (measuring && switchMs && continuous.length &&
          t - continuous[0] >= switchMs * (switches.length + 1)) {
        lastSwitch = performance.now();
        drive.setTimeOfDay(drive.timeOfDay() === 'day' ? 'dusk' : 'day');
        switches.push(performance.now() - lastSwitch);
      }
      if (last) frames.push(t-last);
      if (measuring && last && drive.speed() >= 85) {
        highway.push(t-last);
        minRatio = Math.min(minRatio, map.getPixelRatio());
      }
      last = t;
      window.driveRaf = requestAnimationFrame(tick);
    };
    window.driveRaf = requestAnimationFrame(tick);
    window.driveTiming = () => {
      cancelAnimationFrame(window.driveRaf);
      map.off('render',rendered);
      const durations = speedIntervals.sort((a,b)=>a-b);
      const span = continuous.at(-1)-continuous[0];
      const movingMs = durations.reduce((a,b)=>a+b,0);
      const profile = Object.fromEntries(Object.entries(costs).map(([k,v])=>[k,
        [v.length,Math.round(v.reduce((a,b)=>a+b,0)),Math.round(Math.max(0,...v))]])
        .filter(([k,v])=>!k.startsWith('layer/') || v[1]>150));
      frames.sort((a,b) => a-b);
      highway.sort((a,b) => a-b);
      return {hour:drive.timeOfDay(), buildings:features.length, ahead500m:distances.filter(d => d>500).length,
        ...(highway.length && {minRatio,terrain:!!map.getTerrain(),...(window.profileDrive && {profile:JSON.stringify(profile)}),
          measurementSeconds: span/1000, resets, highwaySeconds: movingMs/1000,
          startHour, switches:switches.length, switchCostMaxMs:+Math.max(0,...switches).toFixed(1),
          preloadedPalettes,
          phaseFps:Object.fromEntries(Object.entries(phases).filter(([,v])=>v[1])
            .map(([k,[count,ms]])=>[k,+(1000*count/ms).toFixed(1)])),
          transitionWorstMs:Math.round(Math.max(0,...transitionFrames)),
          resetWorstMs:Math.round(Math.max(0,...resetFrames)),
          fullOver50:continuous.filter((t,i)=>i && t-continuous[i-1]>50).length,
          fullFps: +(1000*(continuous.length-1)/span).toFixed(1),
          fullWorstMs: Math.round(continuous.reduce((m,t,i)=>i?Math.max(m,t-continuous[i-1]):0,0)),
          renderFps: +(1000*durations.length/movingMs).toFixed(1),
          renderP99:Math.round(durations[Math.floor(durations.length*.99)]),
          renderP95:Math.round(durations[Math.floor(durations.length*.95)]),
          worstRenderMs:Math.round(durations.at(-1)),
          over50ms:durations.filter(ms=>ms>50).length,
          stalls:JSON.stringify(stalls),
          highwayFrames:highway.length, highwayMedianMs:Math.round(highway[Math.floor(highway.length*.5)]),
          highwayP95Ms:Math.round(highway[Math.floor(highway.length*.95)])}),
        frames:frames.length, medianMs:Math.round(frames[Math.floor(frames.length*.5)]),
        p95Ms:Math.round(frames[Math.floor(frames.length*.95)])};
    };
  })));
  const [a,b] = pages;
  for (const rows of latest) assert.equal(rows.filter(p=>p.name.startsWith('Driver')).length,2);
  const driver = i => latest[i].find(p=>p.name === 'Driver ' + (21+i));
  const until = async (predicate, msg, timeoutMs = 8000) => {
    for (let n=0;n<timeoutMs/50;n++) {
      if (predicate()) return;
      await wait(50);
    }
    throw Error(msg);
  };
  if (process.env.DRIVE_TEST_FAST === '1') {
    const highwayMs = Number(process.env.DRIVE_HIGHWAY_MS ?? 6000);
    const switchMs = Number(process.env.DRIVE_SWITCH_MS ?? 0);
    await a.bringToFront();
    const trace = process.env.DRIVE_TRACE && await a.context().newCDPSession(a);
    if (trace) {
      await trace.send('Profiler.enable');
      await trace.send('Profiler.start');
      trace.on('Tracing.dataCollected', ({value})=>{
        for (const e of value) if (e.dur>200000 && e.ph==='X')
          console.log('slowEvent',e.name,e.tid,Math.round(e.dur/1000));
      });
      await trace.send('Tracing.start',{categories:'devtools.timeline,gpu,cc,blink,toplevel,v8'});
    }
    await a.evaluate(interval => window.startHighwayTiming(interval), switchMs);
    await a.keyboard.down('w');
    await until(() => driver(0).speedMph >= 85, 'lead car did not reach 85 mph');
    await wait(highwayMs);
    await a.evaluate(() => window.stopHighwayTiming());
    if (trace) {
      await trace.send('Tracing.end');
      const {profile} = await trace.send('Profiler.stop');
      const nodes = new Map(profile.nodes.map(n=>[n.id,n]));
      for (const n of nodes.values()) for (const id of n.children??[]) nodes.get(id).parent=n;
      for (let n of [...nodes.values()].sort((a,b)=>b.hitCount-a.hitCount).slice(0,10)) {
        const stack = [n.hitCount];
        for (;n && stack.length<10;n=n.parent) stack.push(n.callFrame.functionName||n.callFrame.url.split('/').pop());
        console.log('slowEvent',stack.join(' '));
      }
    }
    // A stint can finish just as a lap resets. Clear the starting grid
    // after timing stops so the next driver can accelerate unobstructed.
    await until(() => driver(0).speedMph >= 85 && driver(0).lat > 33.450,
      'lead car did not clear the start', 30000);
    await capture('fast');
    await a.keyboard.up('w');
    await b.bringToFront();
    await b.evaluate(interval => window.startHighwayTiming(interval), switchMs);
    await b.keyboard.down('w');
    await until(() => driver(1).speedMph >= 85, 'second car did not reach 85 mph', 30000);
    await wait(highwayMs);
    await b.evaluate(() => window.stopHighwayTiming());
    await until(() => driver(1).speedMph >= 85, 'second car did not resume highway speed', 30000);
    await capture('pursuit');
    await b.keyboard.up('w');
    const results = await Promise.all(pages.map(page => page.evaluate(() => window.driveTiming())));
    console.log('High-speed performance', results);
    if (switchMs) assert.ok(results.every(r=>r.switches>0 && r.preloadedPalettes===3 &&
      r.phaseFps.day && r.phaseFps.dusk), 'Missing preloaded palettes or lighting switches');
    assert.ok(results.every(r => r.highwayFrames && r.ahead500m && r.renderFps > 0 &&
      r.measurementSeconds >= highwayMs / 1000 * .9 && r.highwaySeconds >= highwayMs / 1000 * .65),
      'Expected sustained highway renders and distant buildings in both windows');
    await Promise.all(pages.map(checkSkyline));
  } else {
  await a.bringToFront();
  await a.keyboard.down('w');
  await until(()=>driver(0).speedMph >= 18,'first driver did not move');
  await b.bringToFront();
  await a.keyboard.up('w');
  await until(()=>driver(0).speedMph < 1,'first driver did not coast to rest');
  await capture('moving');
  const perf = await b.evaluate(() => window.__driveModelPerf);
  console.log('Opponent lighting', perf);
  if ((process.env.DRIVE_TEST_HOUR ?? 'dusk') === 'dusk') {
    assert.ok(perf?.shadedCars > 0, 'Expected the opponent in building shade at dusk');
  }
  assert.equal(perf?.detail, 1, 'Only the nearby opponent should be visible through the windshield');
  await b.keyboard.down('w');
  await until(()=>[...impacts[0]].some(t=>impacts[1].has(t)),'no shared impact');
  await capture('impact');
  await b.keyboard.down('d');
  await wait(950);
  await b.keyboard.up('d');
  await b.keyboard.up('w');
  await capture('turn');
  await b.keyboard.down('s');
  await until(()=>driver(1).speedMph < -1,'reverse failed');
  await b.keyboard.up('s');
  await capture('reverse');
  const timings = await Promise.all(pages.map(page => page.evaluate(() => window.driveTiming())));
  console.log('Street performance', timings);
  assert.ok(timings.every(t => t.ahead500m > 0), 'Missing distant Phoenix buildings');
  if (simulateLoss) {
    console.log('Tile recovery', {dropped,recovered});
    assert.ok(dropped && recovered, 'Expected a failed tile followed by a successful request');
  }
  await Promise.all(pages.map(page => page.evaluate(() => {
    window.ng.getComponent(document.querySelector('app-drive')).altitude.set(120);
  })));
  await wait(1800);
  await Promise.all(pages.map(page => page.waitForFunction(() => {
    const map = window.ng.getComponent(document.querySelector('app-drive')).cityMap;
    return map.isSourceLoaded('openmaptiles') && map.isSourceLoaded('drive-skyline') &&
      map.isSourceLoaded('drive-roof-details');
  }, null, {timeout: 20000, polling: 300})));
  await wait(900);
  await capture('roofs');
  for (const page of pages) {
    const detail = await page.evaluate(async () => {
      const map = window.ng.getComponent(document.querySelector('app-drive')).cityMap;
      const data = await map.getSource('drive-roof-details').getData();
      const layers = ['drive-roof-details','drive-roof-wall-shade'];
      const features = map.queryRenderedFeatures({layers});
      const kind = f => f.properties.rooftop ? 'roof shade' : f.properties.shade ? 'wall shade' : 'equipment';
      return ['equipment','wall shade','roof shade'].map(id => ({
        id, count: data.features.filter(f => kind(f) === id).length,
        visible: features.filter(f => kind(f) === id).length,
      }));
    });
    console.log('Roof view', detail);
    assert.ok(detail.every(d => d.count > 0 && d.visible > 0), 'Expected rendered rooftop details and neighboring shadows');
  }
  await Promise.all(pages.map(page => page.evaluate(() => {
    window.driveStartedAt = performance.now();
    window.ng.getComponent(document.querySelector('app-drive')).altitude.set(0);
  })));
  await Promise.all(pages.map(checkSkyline));
  await capture('return');
  console.log('Confirmed', {impacts, walls, brakes});
  }
} catch(e) {
  if (pages.length) await capture('failure').catch(()=>{});
  throw e;
} finally {
  console.log([...failures].slice(0,12));
  await Promise.all(browsers.map(b=>b.close()));
  room.kill();
}
