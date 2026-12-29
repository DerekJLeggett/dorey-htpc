// Runs in a real /drive page. Read room poses and use the same steering
// and pedals as the touch controls. Never write positions or room state.
export function pilot({seat,duel}) {
  const drive = window.ng.getComponent(document.querySelector('app-drive'));
  const route = drive.multiplayer.route();
  const origin = route[0];
  const xy = p => [(p.lon-origin.lon)*111320*Math.cos(origin.lat*Math.PI/180),(p.lat-origin.lat)*111320];
  const points = route.map(xy);
  if (points.length < 2) throw Error('Missing race course');
  // The pole car takes a wide line through the opening corner.
  // Shift the target path only. The room owns physics and scoring.
  const wide = duel && seat===0;
  const turn=points.findIndex(([x],i)=>i>0 && Math.abs(points[i+1]?.[0]-x)>4);
  const direction=wide ? Math.sign(points[turn+1][0]-points[turn][0]) : 0;
  const apex=wide ? points[turn].slice() : null;
  if(wide) {
    for(let i=1;i<points.length;i++){
      const p=points[i], d=Math.hypot(p[0]-apex[0],p[1]-apex[1]);
      if(d>90) continue;
      const offset=4.2*Math.min(1,(90-d)/42);
      if(i<=turn) p[0]-=direction*offset;
      if(i>=turn) p[1]+=offset;
    }
  }
  let total=0;
  const lines = points.slice(1).map(([x,y],i)=>{
    const [a,b]=points[i];
    const length=Math.hypot(x-a,y-b);
    const start=total;
    total+=length;
    return {start,a,b,length,u:(x-a)/length,v:(y-b)/length};
  });
  // Use distance along the route so the leader stays visible around corners.
  function project(car) {
    const [x,y]=xy(car);
    let nearest=Infinity, segment=0, t=0;
    lines.forEach(({a,b,u,v,length},i)=>{
      const s=Math.max(0,Math.min(length,(x-a)*u+(y-b)*v));
      const d=Math.hypot(a+s*u-x,b+s*v-y);
      if (d<nearest) {nearest=d; segment=i; t=s;}
    });
    const line=lines[segment];
    const behind=segment===0 && t===0 ? (x-line.a)*line.u+(y-line.b)*line.v : 0;
    return {x,y,segment,t,progress:line.start+t+behind};
  }
  const timer = setInterval(()=>{
    if (drive.match()?.state==='ended') {
      clearInterval(timer);
      drive.touchThrottle.set(0);
      drive.touchBrake.set(0);
      drive.touchSteer.set(0);
      return;
    }
    const car=drive.multiplayer.self();
    if (!car) return;
    const {x,y,segment,t,progress}=project(car);
    // Start steering early enough for the wider radius on either approach.
    const preview=wide && segment<=turn ? 9 : 6;
    let look=Math.max(preview,car.speedMph*.35);
    const opening=wide && segment < turn;
    // Set up a close, rolling duel even when launch timing varies between
    // windows. The outside driver eases off for a distant challenger.
    let pursuit=Infinity;
    if (opening) {
      for (const opponent of drive.multiplayer.players()) {
        if (!opponent.bot || !opponent.connected || opponent.lap!==car.lap) continue;
        const behind=progress-project(opponent).progress;
        if (behind>0) pursuit=Math.min(pursuit,behind);
      }
    }
    const lift=Number.isFinite(pursuit) ? Math.min(1,Math.max(0,(pursuit-10)/20)) : 0;
    let target=opening ? 112 : seat ? 63 : 48;
    let [tx,ty]=points.at(-1);
    let distance=0;
    for(let i=segment;i<lines.length;i++){
      const {a,b,u,v,length}=lines[i];
      const start=i===segment?t:0;
      if(look>0 && look<=length-start){
        tx=a+(start+look)*u;
        ty=b+(start+look)*v;
      }
      look-=length-start;
      distance+=length-start;
      const next=lines[i+1];
      if(next && u*next.u+v*next.v<.99){
        const outside=opening && i+1===turn;
        // Carry momentum on the wide line instead of stopping before turn-in.
        const buffer = outside ? 5 + 5*lift : 12;
        target=Math.min(target,Math.sqrt((outside?(5.5-3*lift)**2:25)+20*Math.max(0,distance-buffer))/.44704);
        // Keep looking for the steering target beyond the apex. On a
        // switchback the finish can be in the opposite direction.
        if (look <= 0) break;
      }
    }
    // Reserve reaction time and braking room. Follow the other browser
    // through bends even when its heading is already on the next street.
    const speed=Math.max(0,car.speedMph*.44704);
    for(const rival of drive.multiplayer.players()){
      if(rival.id===car.id || !rival.connected) continue;
      const gap=project(rival).progress-progress;
      if(gap<=0 || gap>65) continue;
      const pace=Math.max(0,rival.speedMph*.44704);
      const margin=7+speed*.55;
      const safe=Math.sqrt(pace*pace+20*Math.max(0,gap-margin));
      target=Math.min(target,Math.max(0,Math.min(safe,pace+(gap-margin)*.8))/.44704);
    }
    if(wide && Math.hypot(x-apex[0],y-apex[1])<9) target=Math.min(target,8);
    const off=(Math.atan2(tx-x,ty-y)*180/Math.PI-car.bearing+540)%360-180;
    if(Math.abs(off)>12) target=Math.min(target,14);
    drive.touchSteer.set(Math.max(-1,Math.min(1,off/19)));
    drive.touchThrottle.set(car.speedMph<target ? 1 : 0);
    drive.touchBrake.set(car.speedMph>target+3 ? 1 : 0);
  },40);
}

// Compare distance along the actual route, including the grid extension.
// Require a full car length on both sides of an order change. Reset the
// comparison each lap so returning to the grid never counts as a pass.
export function racePasses(route, histories) {
  const scale = Math.cos(route[0].lat * Math.PI / 180) * 111320;
  let start = 0;
  const edges = [];
  for (let i=1; i<route.length; i++) {
    const a = route[i-1], b = route[i];
    const x = (b.lon-a.lon)*scale, y = (b.lat-a.lat)*111320;
    const length = Math.hypot(x,y);
    if (!length) continue;
    edges.push({a,start,length,u:x/length,v:y/length});
    start += length;
  }
  const corners=edges.flatMap((e,i)=>{
    const prev=edges[i-1];
    if(!prev || prev.u*e.u+prev.v*e.v>0.43) return [];
    return [{...e,prev}];
  });
  // Measure order along the bisector rather than snapping an outside
  // driver from the incoming leg to the outgoing leg at the intersection.
  function crossing(row,c) {
    const x=(row[2]-c.a.lon)*scale, y=(row[1]-c.a.lat)*111320;
    const heading=row[4]*Math.PI/180;
    const alignment=e=>Math.sin(heading)*e.u+Math.cos(heading)*e.v;
    return {along:x*(c.u+c.prev.u)+y*(c.v+c.prev.v),range:Math.hypot(x,y),
      turning:alignment(c)>.15 && alignment(c.prev)>.15 && row[3]>2};
  }
  const overlaps=new Map(), previousSample=new Map();
  function progress([,lat,lon]) {
    let nearest = Infinity, result = 0;
    for (const {a,start,length,u,v} of edges) {
      const x=(lon-a.lon)*scale, y=(lat-a.lat)*111320;
      const along=Math.min(length,Math.max(start ? 0 : -80,x*u+y*v));
      const d=(x-along*u)**2+(y-along*v)**2;
      if (d < nearest) {
        nearest=d;
        result=start+along;
      }
    }
    return result;
  }
  const order = new Map(), passes = [];
  const frames = [...new Map(histories.flat())].sort(([a],[b])=>a-b);
  for (const [tick,rows] of frames) {
    const cars=rows.map(row=>({row,name:row[0],lap:row[5],distance:progress(row)}));
    for (const a of cars) for (const b of cars) {
      if (a.name>=b.name || a.lap!==b.lap) continue;
      const key=JSON.stringify([a.name,b.name,a.lap]);
      const last=order.get(key);
      if(last && Math.abs(a.distance-b.distance)<12) {
        const corner=corners.find(c=>Math.abs(c.start-a.distance)<12);
        if(corner) {
          const p=crossing(a.row,corner), q=crossing(b.row,corner);
          const ahead=p.along>q.along?a.name:b.name;
          const sample=previousSample.get(key);
          previousSample.set(key,{ahead,corner,tick});
          if(ahead===last) overlaps.delete(key);
          else if(sample?.ahead===last && sample.corner===corner && sample.tick===tick-1
            && Math.max(p.range,q.range)<10 && p.turning && q.turning) {
            overlaps.set(key,{apexM:Math.round(corner.start),tick,
              bearings:[a.row[4],b.row[4]].map(Math.round)});
          }
        }
      }
      if(Math.abs(a.distance-b.distance)<4.3) continue;
      const first=a.distance>b.distance ? a : b;
      const previous=order.get(key);
      if (previous && previous!==first.name) {
        const overlap=overlaps.get(key);
        if(overlap) {
          const other=first===a ? b : a;
          const separation=Math.hypot((first.row[1]-other.row[1])*111320,(first.row[2]-other.row[2])*scale);
          if(separation<4.3) continue;
        }
        const corner=overlap && tick-overlap.tick<50 && Math.abs(first.distance-overlap.apexM)<18 ? overlap : undefined;
        passes.push({tick,lap:a.lap+1,driver:first.name,passed:previous,metres:Math.round(first.distance),corner});
      }
      overlaps.delete(key);
      order.set(key,first.name);
    }
  }
  return passes;
}
