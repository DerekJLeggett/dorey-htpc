// Run with the Angular dev server listening on 127.0.0.1:4287.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { cpus, freemem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const port = 33000 + process.pid % 9000;
const room = spawn(process.env.DRIVE_ROOM_EXE ?? fileURLToPath(new URL('../src-tauri/target/debug/room.exe', import.meta.url)), [], {
  windowsHide: true,
  env: { ...process.env, THEDOREY_MULTIPLAYER_PORT: String(port), THEDOREY_MULTIPLAYER_BIND: '127.0.0.1' },
});
const browsers = [];
const pages = [];
const memory = [];
let monitor;
let pressureTimer;
const pressureEvents = [];
const latest = [];
const duel = process.env.DRIVE_TEST_CORNER === '1';
// DRIVE_TEST_CORNER=1 plus DRIVE_TEST_CITY=ladder or switchbacks.
const ladder = process.env.DRIVE_TEST_CITY === 'ladder';
const switchbacks = process.env.DRIVE_TEST_CITY === 'switchbacks';
const firstStreet = ladder || process.env.DRIVE_TEST_CITY === 'first';
const fourth = ladder || switchbacks || process.env.DRIVE_TEST_CITY === 'fourth';
const technical = fourth || process.env.DRIVE_TEST_CITY === 'technical';
const city = firstStreet || technical || process.env.DRIVE_TEST_CITY === '1';
const out = 'test-results/drive-windows' + (duel ? '/corners' : '') + (ladder ? '/ladder' : switchbacks ? '/switchbacks' : firstStreet ? '/first' : fourth ? '/fourth' : technical ? '/technical' : city ? '/city' : '');
const circuit = city || process.env.DRIVE_TEST_CIRCUIT === '1';
const race = circuit || process.env.DRIVE_TEST_RACE === '1';
const histories = [[],[]];
const propFrames = [new Map(),new Map()];
const propHits = new Map();
let gridProps;
const resultsBySeat = [];
let match;
let grid;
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
  await Promise.all((race && !circuit ? [0] : [0,1]).map(async i => {
    const browser = await chromium.launch({headless:false,args:[
      '--window-position=' + (i * 850) + ',0','--window-size=860,780',
      '--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding',
      ...(process.env.DRIVE_DEFAULT_GPU_PROBE ? [] : ['--collect-dawn-info-eagerly']),
    ]});
    browsers.push(browser);
    const page = await browser.newPage({viewport:{width:840,height:660}});
    if (process.env.DRIVE_PROFILE) await page.addInitScript(() => { window.profileDrive = true; });
    if (process.env.DRIVE_SAMPLE) await page.addInitScript(() => { window.sampleShaders = true; });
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
          if (race && data.match?.race) {
            if (city && data.sandbox?.length) {
              gridProps ??= data.sandbox;
              if (data.match.state === 'live') {
                propFrames[i].set(data.tick,JSON.stringify(data.sandbox));
                for (const [id,index] of data.propHits ?? []) {
                  const driver = data.players.find(p=>p.id===id);
                  propHits.set(data.tick+'-'+id+'-'+index,{
                    tick:data.tick,driver:driver?.name,bot:!!driver?.bot,index,
                    kind:['cone','barrel','crate','barrier'][data.sandbox[index][0]],
                  });
                }
              }
            }
            match = data.match;
            grid ??= data.players;
            resultsBySeat[i] = data.match;
            if (circuit && data.match.state === 'live') histories[i].push([data.tick,
              data.players.map(p=>[p.name,p.lat,p.lon,p.speedMph,p.bearing,p.lap,p.checkpoint,p.impactMps??0])]);
          }
          latest[i] = data.players;
          if (data.players.some(p => p.impactMps > 1)) impacts[i].add(data.tick);
        }
      });
    });
    await page.addInitScript(({i, hour, circuit, city, technical, fourth, firstStreet, ladder, switchbacks}) => {
      sessionStorage.setItem('thedorey.guest', String(21+i));
      localStorage.setItem('thedorey.drive.time', hour);
      const points = circuit ? [] : Array.from({length:101},(_,k)=>({lat:33.4484+k*10/111320,lon:-112.07384}));
      let distanceM = 1000;
      if (city) {
        // Downtown Phoenix, closed race. Street geometry adapted from
        // © OpenStreetMap contributors (https://osm.org/copyright), via
        // OpenFreeMap z14/3091/6575. Central, Madison, 1st, Jefferson,
        // 2nd, Washington, Central. Preserve each intersection exactly.
        const path = [
          // Opposite direction on Madison for a left-hand opening duel.
          ...(firstStreet ? [
            [33.44350,-112.072526],[33.446079,-112.072531],
            [33.446079,-112.073770],[33.447163,-112.073786],
            [33.447118,-112.072552]
          ] : [
            [33.44350,-112.07375],[33.446079,-112.07377],
            [33.446079,-112.072531],[33.447118,-112.072552]
          ]),
          [33.447046,-112.072048],[33.446970,-112.071716],
          [33.446836,-112.071308],[33.446988,-112.071260],
          [33.448228,-112.071260],[33.448192,-112.072558],
          [33.448201,-112.073808],
          // Extend west via 1st Avenue, Jefferson, 3rd Avenue and Madison.
          ...(technical ? [
            [33.448228,-112.075101],[33.447163,-112.075117],
            [33.447189,-112.076072],[33.447154,-112.077692],
            // Alternate north to Washington before turning south again.
            ...(switchbacks ? [
              [33.448241,-112.077708],[33.448232,-112.078968],
              [33.447131,-112.078947],[33.446151,-112.078952]
            ] : [
              [33.446066,-112.077702],[33.446070,-112.078952],
              ...(fourth ? [[ladder ? 33.44555 : 33.445100,-112.078943]] : [])
            ])
          ] : [[33.450300,-112.073824]])
        ];
        distanceM = 0;
        for (let j=1;j<path.length;j++) {
          const [lat,lon]=path[j-1], dy=path[j][0]-lat, dx=path[j][1]-lon;
          const length=111320*Math.hypot(dy,dx*Math.cos(lat*Math.PI/180));
          distanceM+=length;
          const count=Math.ceil(length/8);
          for(let k=0;k<count;k++) points.push({lat:lat+dy*k/count,lon:lon+dx*k/count});
        }
        points.push({lat:path.at(-1)[0],lon:path.at(-1)[1]});
      } else if (circuit) {
        // Synthetic closed-course fixture on open ground. Two square corners
        // and alternating bends between the server's five scoring gates.
        const path = [[0,0],[0,160],[90,250],[90,340],[-30,340],[-30,510],[60,600],[60,740]];
        distanceM = 0;
        for (let j=1;j<path.length;j++) {
          const [x,y]=path[j-1], dx=path[j][0]-x, dy=path[j][1]-y;
          distanceM+=Math.hypot(dx,dy);
          for (let k=0;k<12+(j===path.length-1?1:0);k++) points.push({
            lat:40.78+(y+dy*k/12)/111320,lon:-113.85+(x+dx*k/12)/(111320*Math.cos(40.78*Math.PI/180))
          });
        }
      }
      const name = city ? 'Downtown Phoenix' : circuit ? 'Salt Flats Test Course' : 'Central Ave';
      localStorage.setItem('thedorey.drive.roads', JSON.stringify([{
        key:'33.448,-112.074',atMs:Date.now(),road:{name,highway:'primary',points,
          distanceM,segments:[{fromM:0,name,highway:'primary'}],startDistanceM:0},
      }]));
    }, {i, circuit, city, technical, fourth, firstStreet, ladder, switchbacks, hour: i === 0 ? 'day' : process.env.DRIVE_TEST_HOUR ?? 'dusk'});
    await page.goto('http://127.0.0.1:4287/drive?room=ws://127.0.0.1:'+port+'/',{waitUntil:'domcontentloaded'});
    await page.locator('#drive-start-melee-drive').waitFor({timeout:15000});
    // The default Phoenix preset now starts at Tempe Town Lake.
    if (circuit) await page.evaluate(() => {
      window.ng.getComponent(document.querySelector('app-drive')).chooseSoloCity({
        name: 'Downtown Phoenix', lat: 33.4484, lon: -112.074,
      });
    });
  }));
  let countdown;
  for (const page of pages) {
    await page.evaluate(() => { window.driveStartedAt = performance.now(); });
    await page.locator(race ? '#drive-start-melee-race' : '#drive-start-melee-drive').dispatchEvent('click');
    if (race && page===pages[0]) {
      // Observe the standing start while the second window's tiles load.
      countdown = page.locator('.drive-hud__race').filter({hasText:'Start in'})
        .waitFor({timeout:10000}).then(()=>true,()=>false);
    }
    await page.locator('#drive-hud').waitFor({timeout:15000});
  }
  if (race) {
    const page = pages[0];
    let course;
    if (circuit) {
      const {pilot} = await import('./drive-circuit.mjs');
      await Promise.all(pages.map(async (p,i)=>{
        await p.waitForFunction(()=>{
          const room=window.ng.getComponent(document.querySelector('app-drive')).multiplayer;
          return room.self() && room.route().length>0;
        });
        await p.evaluate(pilot,{seat:i,duel});
      }));
      course = await page.evaluate(()=>window.ng.getComponent(document.querySelector('app-drive')).multiplayer.route());

      if (city) {
        assert.ok(Math.abs(course[0].lat - 33.44350) < 0.00001 &&
          Math.abs(course[0].lon - (firstStreet ? -112.072526 : -112.07375)) < 0.00001,
          'Room did not load the requested downtown circuit');
      }
    } else await page.keyboard.down('w');
    assert.ok(await countdown,'Missing race countdown');
    assert.ok(grid.every(p=>p.speedMph===0));
    assert.equal(new Set(grid.map(p=>p.lat)).size,grid.length);
    let cornerCaptured = false, checkedOpening = false;
    let renderedProps;
    let lap = -1;
    const deadline = Date.now() + (circuit ? 310000 : 130000);
    let nextLog = Date.now();
    while (Date.now() < deadline && match?.state !== 'ended') {
      const self = latest[0]?.find(p=>p.name==='Driver 21');
      if (circuit && Date.now() >= nextLog) {
        console.log('Progress',latest[0].map(p=>[p.name,p.lap,p.checkpoint,Math.round(p.speedMph)]));
        nextLog = Date.now()+20000;
      }
      if (city && !renderedProps && self?.checkpoint >= 1) {
        renderedProps = await Promise.all(pages.map(p=>p.evaluate(()=>{
          const drive = window.ng.getComponent(document.querySelector('app-drive'));
          return drive.sandboxPoses.map(prop=>prop.kind);
        })));
      }
      if (city && !cornerCaptured && self?.checkpoint === 1 && (firstStreet ? self.bearing<335 && self.bearing>255 : self.bearing>25 && self.bearing<105)) {
        await capture('race-madison-');
        cornerCaptured = true;
      }
      if (duel && !checkedOpening && self?.checkpoint>=2) {
        checkedOpening=true;
        const {racePasses}=await import('./drive-circuit.mjs');
        const openingPasses = racePasses(course,histories);
        console.log('Opening passes',openingPasses);
        await writeFile(out+'/opening.json',JSON.stringify({course,histories}));
        if (process.env.DRIVE_REQUIRE_OPENING_PASS === '1') {
          assert.ok(openingPasses.some(p=>p.corner && !p.driver.startsWith('Driver')),
            'No verified overtake in the opening bends');
        }
      }
      const leading = Math.max(...latest[0].map(p=>p.lap));
      if (self && leading !== lap) {
        lap = leading;
        await capture('race-lap-' + lap + '-');
      }
      await wait(150);
    }
    if (!circuit) await page.keyboard.up('w');
    await wait(500);
    await capture('race-result-');
    console.log('Result',match,latest[0].map(p=>[p.name,p.lap,p.checkpoint]));
    await writeFile(out+'/race.json',JSON.stringify({grid,match,players:latest[0]},null,2));
    if (circuit) {
      await writeFile(out+'/circuit.json',JSON.stringify({histories,resultsBySeat,course}));
      const {racePasses} = await import('./drive-circuit.mjs');
      const passes = racePasses(course, histories);
      await writeFile(out+'/passes.json', JSON.stringify(passes,null,2));
      assert.equal(latest[0].length,6);
      assert.equal(resultsBySeat.length,2);
      assert.ok(resultsBySeat.every(r=>r.state==='ended' && r.winner.name===match.winner.name));
      assert.ok(histories.every(h=>h.some(([,rows])=>rows.filter(p=>p[0].startsWith('Driver') && p[3]>5).length===2)));
      const peer = new Map(histories[1]);
      let sharedHits = 0;
      // A client may miss a snapshot. Count each server tick once across both feeds.
      const browserHits = new Set();
      const botHits = new Set();
      const allHits = new Set();
      const ticks = new Set();
      for (const history of histories) {
        for (const [tick,rows] of history) {
          ticks.add(tick);
          if (rows.some(p=>p[7]>0)) allHits.add(tick);
          if (rows.filter(p=>!p[0].startsWith('Driver') && p[7]>0).length>=2) botHits.add(tick);
          if (rows.filter(p=>p[0].startsWith('Driver') && p[7]>2.5).length===2) browserHits.add(tick);
        }
      }
      const passed = new Set();
      for (const [tick, rows] of histories[0]) {
        const lead = rows.find(row=>row[0]==='Driver 21');
        if (!lead || !peer.has(tick)) continue;
        if (rows.some(p=>p[7]>2.5)) {
          assert.deepEqual(rows,peer.get(tick),'Clients disagree on impact tick '+tick);
          sharedHits++;
        }
        // Driver 21 starts on pole. Count only full-car passes on the
        // first straight, before any corner or reset could reorder the field.
        for (const [name,lat,,,,completed] of rows) {
          if (!name.startsWith('Driver') && !lead[5] && !completed && lat < (city ? 33.446079 : 40.78+160/111320) &&
              (lat-lead[1])*111320>4.3) passed.add(name);
        }
      }
      // Preserve the approach and exit around every contact, even when
      // only one browser received the impact snapshot. Keep this small
      // enough to replay without the full two-client race recording.
      const frames=new Map(histories.flat());
      const replay=new Set();
      for(const hit of allHits) {
        for(let t=hit-40;t<=hit+10;t++) if(frames.has(t)) replay.add(t);
      }
      await writeFile(out+'/contacts.json',JSON.stringify({
        ticks:ticks.size, impacts:[...allHits].sort((a,b)=>a-b),
        frames:[...replay].sort((a,b)=>a-b).map(t=>[t,frames.get(t)])
      }));
      console.log('Simultaneous bot impacts at any speed',botHits.size);
      if (city) {
        let shared = 0;
        for (const [tick,rows] of propFrames[0]) {
          if (!propFrames[1].has(tick)) continue;
          assert.equal(rows,propFrames[1].get(tick),'Prop mismatch at tick '+tick);
          shared++;
        }
        const report = {count:gridProps?.length,shared,hits:[...propHits.values()],gridProps,renderedProps};
        await writeFile(out+'/sandbox.json',JSON.stringify(report,null,2));
        console.log('Race sandbox',report.count,shared,report.hits.length);
        assert.ok(gridProps?.length && shared>100,'Expected a shared race sandbox');
        const kinds=gridProps.map(row=>['cone','barrel','crate','barrier'][row[0]]);
        assert.deepEqual(renderedProps,[kinds,kinds],'Both windows should render every room prop');
        assert.equal(new Set(propFrames.flatMap(m=>[...m.keys()])).size,ticks.size);
      }
      console.log('Race coverage', {ticks:ticks.size, impactTicks:allHits.size});
      console.log('Browser pair impact ticks above 2.5 m/s',browserHits.size);
      console.log('Shared impacts and first-straight passes',sharedHits,[...passed]);
      if (city) {
        assert.equal(ticks.size, Math.max(...ticks)-Math.min(...ticks)+1,'Missing race snapshots');
        assert.equal(allHits.size,0,'City race recorded an impact');
      }
      if (duel) {
        console.log('Corner passes',passes.filter(p=>p.corner));
        assert.ok(passes.some(p=>p.corner && !p.driver.startsWith('Driver')), 'No verified corner pass');
      }
      assert.ok(passes.some(p=>!p.driver.startsWith('Driver') && p.passed==='Driver 21'),
        'No full-length bot pass on the pole car');
      assert.ok(latest[0].filter(p=>!p.bot).every(p=>p.lap>0),'Both browsers must complete a lap');
    }
    assert.equal(grid.filter(p=>p.bot).length,4);
    assert.equal(match.state,'ended');
    assert.ok(latest[0].some(p=>p.lap===3));
    assert.equal(match.remainingMs,0);
    assert.equal(latest[0][0].name,match.winner.name);
    assert.ok(latest[0].every(p=>p.speedMph===0));
    const first = page.locator('.drive-victory__row--first .drive-victory__name');
    await first.waitFor({timeout:5000});
    assert.ok((await first.innerText()).includes(match.winner.name));
  } else {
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
    const lowIntervals = [];
    const rushIntervals = [], peerPauses = [];
    let crossings = 0, previousSpeed = 0;
    const resizes = [];
    let ratio = map.getPixelRatio();
    let previousHighway = false;
    let resets = 0;
    let previousLat;
    let measuring = false;
    let switchMs = 0, lastSwitch = -Infinity, lastReset = -Infinity;
    const switches = [], transitionFrames = [], resetFrames = [];
    const startHour = drive.timeOfDay();
    const preloadedPalettes = drive.palettes.size;
    const phases = {day: [0,0], dusk: [0,0]};
    window.startHighwayTiming = interval => {
      measuring = true;
      switchMs = interval;
      continuous.push(performance.now());
    };
    window.stopHighwayTiming = () => { measuring = false; };
    const costs = {};
    const shaders = [];
    if (window.sampleShaders) {
      const cache = map.painter.programCache;
      const original = cache.getProgram;
      cache.getProgram = function(variant) {
        const t = performance.now();
        const program = original.call(this,variant);
        const ms = performance.now()-t;
        if (ms > 5) shaders.push([Math.round(ms),variant.name,variant.defines,variant.programConfiguration?.cacheKey]);
        return program;
      };
    }
    const stalls = [];
    const gaps = [];
    window.renderGaps = gaps;
    if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
      new PerformanceObserver(list => {
        for (const frame of list.getEntries()) {
          if (frame.duration < 50 || !measuring || frame.startTime < continuous[0]) continue;
          const script = [...frame.scripts].sort((a,b)=>b.duration-a.duration)[0];
          stalls.push([Math.round(frame.startTime),Math.round(frame.duration),script?.sourceFunctionName,script?.invoker,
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
      const now = performance.now();
      continuous.push(now);
      const lat = drive.selfTrack.latest()?.lat ?? map.getCenter().lat;
      if (previousLat - lat > .005) { resets++; lastReset = now; }
      previousLat = lat;
      const delta = now - continuous.at(-2);
      const speed = drive.speed();
      if (speed >= 42 && previousSpeed < 42) crossings++;
      if (speed >= 38 && speed <= 46) rushIntervals.push(delta);
      previousSpeed = speed;
      if (map.getPixelRatio() !== ratio) {
        ratio = map.getPixelRatio();
        resizes.push({at:now, ratio, ms:delta, speed:drive.speed()});
      }
      if (delta > 40) gaps.push({start:now-delta,ms:delta,speed:drive.speed(),
        reset:now-lastReset<1500,lighting:now-lastSwitch<1500});
      const phase = phases[drive.timeOfDay()];
      if (phase && delta > 0) { phase[0]++; phase[1] += delta; }
      if (now-lastSwitch < 1500) transitionFrames.push(delta);
      if (now-lastReset < 1500) resetFrames.push(delta);
      if (highwaySpeed) {
        if (previousHighway) speedIntervals.push(now-renders.at(-1));
        renders.push(now);
      } else if (!previousHighway) {
        lowIntervals.push(delta);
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
      if (last && t-last > 40) peerPauses.push([performance.timeOrigin + last, t-last]);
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
      const span = continuous.length ? continuous.at(-1)-continuous[0] : 0;
      // Measure contiguous one-second windows as well as the full average.
      const seconds = Array(Math.floor(span / 1000)).fill(0);
      for (let i=1; i<continuous.length; i++) {
        const second = Math.floor((continuous[i]-continuous[0])/1000);
        if (second < seconds.length) seconds[second]++;
      }
      const movingMs = durations.reduce((a,b)=>a+b,0);
      const lowMs = lowIntervals.reduce((a,b)=>a+b,0);
      const profile = Object.fromEntries(Object.entries(costs).map(([k,v])=>[k,
        [v.length,Math.round(v.reduce((a,b)=>a+b,0)),Math.round(Math.max(0,...v))]])
        .filter(([k,v])=>!k.startsWith('layer/') || v[1]>150));
      frames.sort((a,b) => a-b);
      highway.sort((a,b) => a-b);
      return {hour:drive.timeOfDay(), buildings:features.length, ahead500m:distances.filter(d => d>500).length,
        ...(highway.length && {minRatio,terrain:!!map.getTerrain(),...(window.profileDrive && {profile:JSON.stringify(profile)}),
          measurementSeconds: span/1000, resets, highwaySeconds: movingMs/1000,
          startMs:continuous[0], worstSecond:Math.min(...seconds),
          secondsBelow55:seconds.filter(n=>n<55).length,
          secondsAt60:seconds.filter(n=>n>=60).length,
          pressureFrames:continuous.flatMap((t,i)=>i && t-continuous[i-1]>33.333
            ? [[t,t-continuous[i-1]]] : []),
          lowSeconds:lowMs/1000, lowFps:lowMs ? +(1000*lowIntervals.length/lowMs).toFixed(1) : null,
          lowWorstMs:Math.round(Math.max(0,...lowIntervals)),
          lowOver50:lowIntervals.filter(ms=>ms>50).length,
          crossings, rushFrames:rushIntervals.length, rushWorstMs:Math.max(0,...rushIntervals),
          peerPauses,
          resizes,
          startHour, switches:switches.length, switchCostMaxMs:+Math.max(0,...switches).toFixed(1),
          preloadedPalettes,
          meshopt:drive.meshOptimizer.stats,
          phaseFps:Object.fromEntries(Object.entries(phases).filter(([,v])=>v[1])
            .map(([k,[count,ms]])=>[k,+(1000*count/ms).toFixed(1)])),
          transitionWorstMs:Math.round(Math.max(0,...transitionFrames)),
          resetWorstMs:Math.round(Math.max(0,...resetFrames)),
          fullOver50:continuous.filter((t,i)=>i && t-continuous[i-1]>50).length,
          fullOver33:continuous.filter((t,i)=>i && t-continuous[i-1]>1000/30).length,
          longestGaps:gaps.slice().sort((a,b)=>b.ms-a.ms).slice(0,5),
          fullFps: +(1000*(continuous.length-1)/span).toFixed(1),
          fullWorstMs: Math.round(continuous.reduce((m,t,i)=>i?Math.max(m,t-continuous[i-1]):0,0)),
          renderFps: +(1000*durations.length/movingMs).toFixed(1),
          renderP99:Math.round(durations[Math.floor(durations.length*.99)]),
          renderP95:Math.round(durations[Math.floor(durations.length*.95)]),
          worstRenderMs:Math.round(durations.at(-1)),
          over50ms:durations.filter(ms=>ms>50).length,
          stalls:JSON.stringify(stalls),
          shaders:JSON.stringify(shaders),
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
    const sample = async page => {
      if (!process.env.DRIVE_SAMPLE) return async () => {};
      const session = await page.context().newCDPSession(page);
      await session.send('Performance.enable');
      const {metrics} = await session.send('Performance.getMetrics');
      const origin = metrics.find(m=>m.name==='NavigationStart').value*1000;
      const tasks = [];
      if (process.env.DRIVE_TASK_TRACE) {
        session.on('Tracing.dataCollected',({value})=>{
          for (const e of value) if (e.ph==='X' && e.dur>30000) {
            tasks.push({start:e.ts/1000-origin,ms:e.dur/1000,name:e.name,thread:e.tid});
          }
        });
        await session.send('Tracing.start',{categories:'-*,toplevel,devtools.timeline,v8,gpu,blink,cc'});
      }
      await session.send('Profiler.enable');
      await session.send('Profiler.setSamplingInterval',{interval:1000});
      await session.send('Profiler.start');
      return async () => {
        const {profile} = await session.send('Profiler.stop');
        if (process.env.DRIVE_TASK_TRACE) {
          const done = new Promise(resolve=>session.once('Tracing.tracingComplete',resolve));
          await session.send('Tracing.end');
          await done;
        }
        const gaps = await page.evaluate(()=>window.renderGaps);
        const nodes = new Map(profile.nodes.map(n=>[n.id,n]));
        for (const n of nodes.values()) for (const id of n.children??[]) nodes.get(id).parent=n;
        let clock = profile.startTime/1000-origin;
        const times = profile.timeDeltas.map(dt=>clock+=dt/1000);
        for (const gap of gaps.sort((a,b)=>b.ms-a.ms).slice(0,6)) {
          const counts = new Map();
          for (let i=0;i<times.length;i++) {
            if (times[i]<gap.start || times[i]>gap.start+gap.ms) continue;
            let node=nodes.get(profile.samples[i]);
            const stack=[];
            while (node && stack.length<5) {
              stack.push(node.callFrame.functionName || node.callFrame.url.split('/').pop()?.split('?')[0]);
              node=node.parent;
            }
            const key=stack.join('/');
            counts.set(key,(counts.get(key)??0)+profile.timeDeltas[i]);
          }
          const top=[...counts].sort((a,b)=>b[1]-a[1]).slice(0,4);
          const overlap=tasks.filter(e=>e.start<gap.start+gap.ms && e.start+e.ms>gap.start);
          if (overlap.length) console.log('Gap tasks',overlap.slice(-12).map(e=>e.name+'/'+e.thread+'/'+Math.round(e.ms)).join(' '));
          console.log('Gap',Math.round(gap.start),Math.round(gap.ms),gap.reset,gap.lighting,
            top.map(([k,v])=>Math.round(v/1000)+'ms '+k).join(' '));
        }
        await session.detach();
      };
    };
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
    const finishA = await sample(a);
    let previousCpu;
    const sampleMemory = () => {
      const cpu = cpus().reduce((sum,{times})=>{
        sum.idle += times.idle;
        sum.total += Object.values(times).reduce((a,b)=>a+b,0);
        return sum;
      },{idle:0,total:0});
      const cpuPct = previousCpu && cpu.total > previousCpu.total
        ? Math.round(100*(1-(cpu.idle-previousCpu.idle)/(cpu.total-previousCpu.total))) : null;
      previousCpu = cpu;
      memory.push({utcMs:Date.now(), freeMiB:Math.round(freemem()/1048576),cpuPct});
    };
    sampleMemory();
    monitor = setInterval(sampleMemory, 1000);
    // Notify only the two test browsers, without exhausting host RAM.
    const pressureMs = Number(process.env.DRIVE_PRESSURE_MS ?? 0);
    if (pressureMs > 0) {
      const sessions = await Promise.all(pages.map(p=>p.context().newCDPSession(p)));
      pressureTimer = setInterval(async () => {
        const event = {utcMs:Date.now(),level:'moderate'};
        pressureEvents.push(event);
        try {
          await Promise.all(sessions.map(s=>s.send('Memory.simulatePressureNotification',{level:event.level})));
        } catch (err) { event.error = String(err); }
      },pressureMs);
    }
    await a.evaluate(interval => window.startHighwayTiming(interval), switchMs);
    await a.keyboard.down('w');
    await until(() => driver(0).speedMph >= 85, 'lead car did not reach 85 mph');
    await wait(highwayMs);
    await a.evaluate(() => window.stopHighwayTiming());
    await finishA();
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
    const finishB = await sample(b);
    await b.evaluate(interval => window.startHighwayTiming(interval), switchMs);
    await b.keyboard.down('w');
    await until(() => driver(1).speedMph >= 85, 'second car did not reach 85 mph', 30000);
    await wait(highwayMs);
    await b.evaluate(() => window.stopHighwayTiming());
    clearInterval(pressureTimer);
    await finishB();
    await until(() => driver(1).speedMph >= 85, 'second car did not resume highway speed', 30000);
    await capture('pursuit');
    await b.keyboard.up('w');
    const results = await Promise.all(pages.map(page => page.evaluate(() => window.driveTiming())));
    const origins = await Promise.all(pages.map(page => page.evaluate(() => performance.timeOrigin)));
    results.forEach((result,i) => {
      result.timeOrigin = origins[i];
      const begin = origins[i] + result.startMs;
      const end = begin + result.measurementSeconds*1000;
      const inStint = s => s.utcMs >= begin && s.utcMs <= end;
      result.minFreeMiB = Math.min(...memory.filter(inStint).map(sample => sample.freeMiB));
      result.pressureEvents = pressureEvents.filter(inStint).map(event => ({
        ...event, slowFrames:result.pressureFrames.filter(([t])=>
          origins[i]+t >= event.utcMs && origins[i]+t < event.utcMs+3000)
      }));
      delete result.pressureFrames;
      for (const gap of result.longestGaps) {
        const at = origins[i] + gap.start;
        const sample = memory.find(s=>s.utcMs>=at) ?? memory.at(-1);
        gap.freeMiB = sample.freeMiB;
        gap.cpuPct = sample.cpuPct;
        gap.peerPauseMs = Math.max(0,...results[1-i].peerPauses
          .filter(([start,ms])=>start<at+gap.ms && start+ms>at).map(([,ms])=>ms));
      }
    });
    for (const result of results) delete result.peerPauses;
    console.log('High-speed performance', results);
    await writeFile(out + '/resources.json', JSON.stringify(memory));
    await writeFile(out + '/timings.json', JSON.stringify(results, null, 2));
    if (pressureMs) assert.ok(pressureEvents.length && pressureEvents.every(e=>!e.error),
      'Memory pressure simulation failed');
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
  }
} catch(e) {
  if (pages.length) await capture('failure').catch(()=>{});
  throw e;
} finally {
  clearInterval(monitor);
  clearInterval(pressureTimer);
  console.log([...failures].slice(0,12));
  await Promise.all(browsers.map(b=>b.close()));
  room.kill();
}
