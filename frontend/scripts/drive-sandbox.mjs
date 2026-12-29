// Start Angular on 127.0.0.1:4287 and build the room before running this test.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const out = 'test-results/drive-sandbox';
const port = 33000 + process.pid % 9000;
const room = spawn(process.env.DRIVE_ROOM_EXE ?? fileURLToPath(new URL('../src-tauri/target/debug/room.exe', import.meta.url)), [], {
  windowsHide: true,
  env: { ...process.env, THEDOREY_MULTIPLAYER_PORT: String(port), THEDOREY_MULTIPLAYER_BIND: '127.0.0.1' },
});
const browsers = [], pages = [], errors = [];
const ticks = [new Map(), new Map()];
const state = () => {
  const d = window.ng.getComponent(document.querySelector('app-drive'));
  return {
    tick: d.multiplayer.snapshotTick(), speed: d.speed(), self: d.multiplayer.playerId(),
    poses: d.sandboxPoses.map(p => [p.kind,p.eastM,p.upM,p.northM,...Object.values(p.rotation)]),
    sounds: window.__driveSounds.filter(s=>s.name.startsWith('sandbox-')).map(s=>s.name),
    localBodies: d.sandboxPhysics.bodies.length,
  };
};
try {
  await mkdir(out,{recursive:true});
  for (let seat=0; seat<2; seat++) {
    const b = await chromium.launch({headless:false,args:[
      '--window-position='+seat*850+',0','--window-size=850,760',
      '--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding',
    ]});
    browsers.push(b);
    const p = await b.newPage({viewport:{width:830,height:680}});
    pages.push(p);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('websocket',ws=>{
      if (!ws.url().includes(':'+port)) return;
      ws.on('framereceived',({payload})=>{
        const data = JSON.parse(payload);
        if (data.kind==='snapshot' && data.sandbox && data.players.length>=2)
          ticks[seat].set(data.tick,data.sandbox);
      });
    });
    await p.addInitScript(i=>{
      sessionStorage.setItem('thedorey.guest',String(21+i));
      const points=Array.from({length:101},(_,j)=>({lat:33.4435+j*0.00008,lon:-112.07375}));
      localStorage.setItem('thedorey.drive.roads', JSON.stringify([{
        key:'33.448,-112.074',atMs:Date.now(),road:{name:'Central Ave',highway:'primary',points,
          distanceM:890,segments:[{fromM:0,name:'Central Ave',highway:'primary'}],startDistanceM:0},
      }]));
    },seat);
    await p.goto('http://127.0.0.1:4287/drive?room=ws://127.0.0.1:'+port+'/',{waitUntil:'domcontentloaded'});
    await p.locator('#drive-start-melee-drive').waitFor();
    await p.evaluate(()=>window.ng.getComponent(document.querySelector('app-drive')).chooseSoloCity({
      name:'Downtown Phoenix',lat:33.4484,lon:-112.074,
    }));
    await p.locator('#drive-start-melee-drive').click();
    await p.waitForFunction(()=>window.ng.getComponent(document.querySelector('app-drive')).sandboxPoses.length===72);
  }
  const read = ()=>Promise.all(pages.map(p=>p.evaluate(state)));
  const initial = await read();
  assert.notEqual(initial[0].self,initial[1].self);
  const drive = async (seat,kind)=>{
    const p=pages[seat];
    await p.keyboard.down('w');
    try {
      await Promise.all(pages.map(page=>page.waitForFunction(name=>window.__driveSounds.some(s=>s.name===name),
        'sandbox-'+kind,{timeout:12000})));
    } finally {await p.keyboard.up('w');}
    await p.keyboard.down('s');
    await p.waitForFunction(()=>window.ng.getComponent(document.querySelector('app-drive')).multiplayer.self().speedMph<2);
    await p.keyboard.up('s');
  };
  // Move the forward car first, leaving the barrels for the rear driver.
  await drive(1,'crate');
  await drive(0,'barrel');
  await Promise.all(pages.map((p,i)=>p.screenshot({path:out+'/player-'+i+'.jpg'})));
  await pages[0].waitForTimeout(3000);
  const final = await read();
  const shared = [...ticks[0].keys()].filter(t=>ticks[1].has(t));
  const hits = new Set();
  for (const t of shared) {
    const rows = ticks[0].get(t);
    assert.deepEqual(rows,ticks[1].get(t));
    rows.forEach((r,i)=>{if (r[8]) hits.add(i);});
  }
  // Rejoin from a fresh page. Props must be restored by hello, and the
  // first snapshot must not replay hits heard before the reload.
  const rejoining = pages[1];
  await rejoining.reload({waitUntil:'domcontentloaded'});
  await rejoining.locator('#drive-start-melee-drive').click();
  await rejoining.waitForFunction(()=>window.ng.getComponent(document.querySelector('app-drive')).sandboxPoses.length===72);
  await rejoining.waitForTimeout(800);
  const resumed = await read();
  const positionError = ([a,b])=>Math.max(...a.poses.map((p,i)=>
    Math.hypot(...p.slice(1,4).map((v,j)=>v-b.poses[i][j+1]))));
  const summary = { beforeReloadM:positionError(final), afterReloadM:positionError(resumed), shared:shared.length, hits:[...hits], errors,
    players:final.map(({poses,...rest})=>({...rest,props:poses.length})) };
  console.log(summary);
  await writeFile(out+'/report.json',JSON.stringify({summary,initial,final,resumed},null,2));
  assert.deepEqual(errors,[]);
  assert.deepEqual(resumed[1].sounds,[]);
  assert.equal(resumed[1].self,initial[1].self);
  assert.ok(summary.afterReloadM < 0.25);
  assert.ok(summary.beforeReloadM < 0.25);
  assert.ok(resumed[1].poses[3][3] > initial[1].poses[3][3] + 1);
  assert.ok(shared.length>=60);
  assert.ok([...hits].some(i=>i<3) && [...hits].some(i=>i>=3 && i<6));
  for (const view of final) {
    assert.equal(view.localBodies,0);
    assert.equal(view.poses.length,72);
    for (const i of hits) assert.notDeepEqual(view.poses[i],initial[0].poses[i]);
  }
} catch(e) {
  for (const p of pages) console.log(await p.evaluate(state).then(({poses,...s})=>[s,poses.slice(0,6)]).catch(()=>null));
  console.log(errors);
  throw e;
} finally {
  await Promise.all(browsers.map(b=>b.close()));
  room.kill();
}
