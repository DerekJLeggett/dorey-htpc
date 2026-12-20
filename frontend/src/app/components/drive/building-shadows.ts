import { ROOF_CAP_M, sunFromLook, timeOfDayLook, type TimeOfDay } from '../../services/city-drive.util';

interface Building {
  ring: number[][];
  height: number;
  holes: number[][][];
}

export const SHADOW_REACH_M = 360;
export const SHADOW_RADIUS_M = 460;

/** Sweep the leeward walls onto the ground. Only outward-facing edges
 * contribute, so opposite walls don't darken the same pavement twice. */
export function shadowBuilder(lat: number, hour: TimeOfDay) {
  const sun = sunFromLook(timeOfDayLook(hour));
  const rad = Math.PI / 180;
  const east = -Math.sin(sun.azimuthDeg * rad) / (111320 * Math.cos(lat * rad));
  const north = -Math.cos(sun.azimuthDeg * rad) / 111320;
  const slope = Math.tan(sun.altitudeDeg * rad);
  const quads: number[][][] = [];
  const buildings: Building[] = [];
  const seen = new Set<string>();
  function project([ring, ...holes]: number[][][], height: number) {
    if (!ring || ring.length < 4) return;
    const key = JSON.stringify(ring);
    if (seen.has(key)) return;
    seen.add(key);
    buildings.push({ ring, height, holes });
    projectRing(ring, height);
  }
  function projectRing(ring: number[][], height: number) {
    const reach = Math.min(SHADOW_REACH_M, height / slope);
    const dx = east * reach;
    const dy = north * reach;
    let area = 0;
    for (let i = 1; i < ring.length; i++) {
      const [x, y] = ring[i - 1];
      const [u, v] = ring[i];
      area += (x - ring[0][0]) * (v - y) - (y - ring[0][1]) * (u - x);
    }
    for (let i = 1; i < ring.length; i++) {
      // Consistent winding lets the canvas nonzero fill merge overlaps.
      const [x, y] = ring[area < 0 ? i : i - 1];
      const [u, v] = ring[area < 0 ? i - 1 : i];
      if ((u - x) * dy >= (v - y) * dx) continue;
      quads.push([[x, y], [u, v], [u + dx, v + dy], [x + dx, y + dy]]);
    }
  }
  function add(geometry: { type: string; coordinates?: unknown }, props: Record<string, unknown> = {}) {
    const height = [Number(props['render_height']), Number(props['height']),
      Number(props['building:levels']) * 3.2].find(h => h > 0 && Number.isFinite(h)) ?? 9;
    if (geometry.type === 'Polygon') project(geometry.coordinates as number[][][], height);
    if (geometry.type === 'MultiPolygon') {
      for (const polygon of geometry.coordinates as number[][][][]) project(polygon, height);
    }
  }
  return { quads, add, buildings, projectRing, east, north, slope };
}

/** Build in local metres. u runs across the sunlight, v runs away from it. */
export function buildingLighting(buildings: Building[], lon: number, lat: number, hour: TimeOfDay) {
  const steps = buildingLightingSteps(buildings, lon, lat, hour);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function* buildingLightingSteps(buildings: Building[], lon: number, lat: number, hour: TimeOfDay) {
  const sun = sunFromLook(timeOfDayLook(hour));
  const angle = sun.azimuthDeg * Math.PI / 180;
  const slope = Math.tan(sun.altitudeDeg * Math.PI / 180);
  const dx = -Math.sin(angle), dy = -Math.cos(angle);
  const mx = 111320 * Math.cos(lat * Math.PI / 180);
  const local = ([x,y]: number[]) => [(x-lon)*mx, (y-lat)*111320];
  const result: GeoJSON.FeatureCollection<GeoJSON.Polygon> = { type: 'FeatureCollection', features: [] };
  function part(points: number[][], base: number, top: number, color: string, rooftop = false) {
    const path = points.map(([x,y]) => [lon+x/mx, lat+y/111320]);
    path.push(path[0]);
    result.features.push({ type: 'Feature', properties: { base, top, color, shade: base === 0 || rooftop, rooftop },
      geometry: { type: 'Polygon', coordinates: [path] } });
  }
  type Edge = { x:number; y:number; a:number; b:number; length:number; u:number; v:number;
    du:number; dv:number; owner:Building };
  const receivers: Edge[] = [];
  const bins = new Map<number, Edge[]>();
  const roofs = new Map<Building, Edge[]>();
  for (const owner of buildings) {
    yield;
    const ring = owner.ring.map(local);
    let area = 0, cx = 0, cy = 0;
    for (let i=1; i<ring.length; i++) {
      const [x,y] = ring[i-1], [p,q] = ring[i];
      const cross = x*q-y*p;
      area += cross;
      cx += (x+p)*cross;
      cy += (y+q)*cross;
    }
    if (Math.abs(area) < 12) continue;
    cx /= 3*area;
    cy /= 3*area;
    if (area < 0) ring.reverse();
    // Distant roofs keep the map's solid cap. Their silhouettes still
    // participate as casters even when the equipment is subpixel.
    const detailed = Math.hypot(cx,cy) <= 240;
    const edges: Edge[] = [];
    if (!owner.holes.length) roofs.set(owner, edges);
    const roof = owner.height + ROOF_CAP_M;
    let longest = 0, cos = 1, sin = 0, clearance = Infinity, inside = false;
    for (let i=1; i<ring.length; i++) {
      const [x,y] = ring[i-1], [p,q] = ring[i];
      const a = p-x, b = q-y, length = Math.hypot(a,b);
      if (!length) continue;
      // Low inward parapets also outline roofs too narrow for a plant room.
      if (detailed && length >= 4 && owner.height >= 6) {
        const ox = -.38*b/length, oy = .38*a/length;
        part([[x,y],[p,q],[p+ox,q+oy],[x+ox,y+oy]],roof,roof+.72,'#b9b6aa');
      }
      if ((y>cy) !== (q>cy) && cx < x+a*(cy-y)/b) inside = !inside;
      const t = Math.min(1, Math.max(0, ((cx-x)*a+(cy-y)*b)/(length*length)));
      clearance = Math.min(clearance, Math.hypot(cx-x-t*a, cy-y-t*b));
      if (length > longest) { longest = length; cos = a/length; sin = b/length; }
      const u = x*dy-y*dx, du = a*dy-b*dx;
      const edge = { x,y,a,b,length,u,du,v:x*dx+y*dy,dv:a*dx+b*dy,owner };
      edges.push(edge);
      if (du > 0.05) receivers.push(edge);
      else if (du < -0.05) {
        for (let j=Math.floor((u+du)/4); j<=Math.floor(u/4); j++) {
          const bucket = bins.get(j) ?? [];
          bucket.push(edge);
          bins.set(j,bucket);
        }
      }
    }
    // A circle clear of every edge keeps the plant inside concave footprints.
    if (!detailed || !inside || clearance < 3 || owner.holes.length || owner.height < 6) continue;
    function box(x:number,y:number,w:number,h:number,z:number,rise:number,color:string) {
      const corners = [[x-w,y-h],[x+w,y-h],[x+w,y+h],[x-w,y+h]];
      part(corners.map(([s,t]) => [cx+s*cos-t*sin,cy+s*sin+t*cos]), roof+z, roof+z+rise, color);
    }
    const r = Math.min(clearance, 13);
    const rise = owner.height > 30 ? 3.6 : 2.1;
    box(-r*.26,0,r*.4,r*.32,0,rise,'#999792');
    box(-r*.26,0,r*.43,r*.35,rise,.24,'#d0ccc0');
    for (const y of [-.26,.26]) {
      box(.46*r,y*r,.19*r,.18*r,0,1.3,'#aab3b6');
      box(.46*r,y*r,.14*r,.13*r,1.3,.12,'#34404b');
    }
    if (owner.height > 45) box(-r*.26,0,.16,.16,rise+.24,5,'#57636e');
  }
  // At a given light-space coordinate, find the highest blocked ray.
  function ceiling(u: number, v: number, owner?: Building, base = 0) {
    let height = 0;
    const casters = bins.get(Math.floor(u/4));
    if (!casters) return 0;
    for (const caster of casters) {
      if (caster.owner === owner) continue;
      const s = (u-caster.u)/caster.du;
      if (s < 0 || s > 1) continue;
      const gap = v-caster.v-s*caster.dv;
      if (gap > .2 && gap <= SHADOW_REACH_M) {
        // Limit the horizontal run from the caster, including only the
        // remaining distance above this receiving plane.
        height = Math.max(height, Math.min(caster.owner.height-gap*slope, base+(SHADOW_REACH_M-gap)*slope));
      }
    }
    return height;
  }
  // Split the roof at its vertices, then pair entry and exit edges in
  // sunlight order. Concave footprints can have several spans per slice.
  for (const [owner, edges] of roofs) {
    yield;
    const cuts = [...new Set(edges.map(edge => edge.u))].sort((a,b) => a-b);
    const at = (edge: Edge, u: number) => edge.v + (u-edge.u)*edge.dv/edge.du;
    const point = (u: number, v: number) => [dy*u+dx*v, dy*v-dx*u];
    const roof = owner.height + ROOF_CAP_M;
    for (let k=1; k<cuts.length; k++) {
      const lo = cuts[k-1], hi = cuts[k], mid = (lo+hi)/2;
      if (hi-lo < .08 || Math.abs(mid) > SHADOW_RADIUS_M) continue;
      const hits = edges.filter(e => (e.u < mid) !== (e.u+e.du < mid))
        .sort((a,b) => at(a,mid)-at(b,mid));
      for (let j=1; j<hits.length; j+=2) {
        const a = hits[j-1], b = hits[j];
        const count = Math.ceil((hi-lo)/(Math.hypot(mid,at(a,mid)) < 160 ? 1.6 : 5));
        // Both roof edges are straight between cuts. Adjacent slices that
        // reach the far edge form a single trapezoid, as do slices ending
        // on the same straight shadow line. Keep gaps and steps separate.
        let from = lo, end = -Infinity;
        for (let i=0; i<=count; i++) {
          const left = lo+(hi-lo)*i/count;
          let next = -Infinity;
          if (i<count) {
            const right = lo+(hi-lo)*(i+1)/count;
            const center = (left+right)/2, start = at(a,center);
            const depth = (ceiling(center,start,owner,roof)-roof)/slope;
            if (depth >= .05) {
              const limit = start+depth;
              next = limit >= Math.max(at(b,left),at(b,right)) ? Infinity : limit;
            }
          }
          if (next === end && !Number.isFinite(next)) continue;
          if (Math.abs(next-end) < .001 &&
              end >= Math.max(at(a,from),at(a,left),at(a,lo+(hi-lo)*(i+1)/count)) &&
              end <= Math.min(at(b,from),at(b,left),at(b,lo+(hi-lo)*(i+1)/count))) continue;
          if (end !== -Infinity) {
            const back = (u: number) => Math.max(at(a,u),Math.min(at(b,u),end));
            part([point(from,at(a,from)),point(left,at(a,left)),point(left,back(left)),
              point(from,back(from))],roof+.015,roof+.055,'#091831',true);
          }
          from = left;
          end = next;
        }
      }
    }
  }
  // Intersect each sunward wall with the silhouettes upstream of it.
  // Coalesce equal-height spans so flat shadow lines need just one strip.
  for (const wall of receivers) {
    yield;
    const { x,y,a,b,length,owner } = wall;
    const distance = Math.hypot(x+a/2,y+b/2);
    if (length < .5 || distance > SHADOW_RADIUS_M) continue;
    const n = Math.ceil(length / (distance < 180 ? 1.25 : 4));
    let last = 0, start = 0;
    for (let i=0; i<=n; i++) {
      let h = 0;
      if (i<n) {
        const t = (i+.5)/n, u = wall.u+wall.du*t, v = wall.v+wall.dv*t;
        h = ceiling(u,v,owner);
        h = Math.min(owner.height, Math.round(h*2)/2);
      }
      if (last === h) continue;
      if (last > 0) {
        const p = x+a*start/n, q = y+b*start/n, e = x+a*i/n, f = y+b*i/n;
        const ox = .14*b/length, oy = -.14*a/length;
        part([[p,q],[e,f],[e+ox,f+oy],[p+ox,q+oy]],0,last,'#071229');
      }
      last = h;
      start = i;
    }
  }
  function vehicleShade(latitude: number, longitude: number, heading: number, length: number, altitude: number) {
    const angle = heading*Math.PI/180;
    const c = Math.cos(angle), s = Math.sin(angle);
    const x = (longitude-lon)*mx, y = (latitude-lat)*111320;
    function sample(side: number, forward: number) {
      const e = x + length*(side*c+forward*s);
      const n = y + length*(forward*c-side*s);
      const h = ceiling(e*dy-n*dx,e*dx+n*dy,undefined,altitude);
      return Math.max(0,Math.min(1,(h-altitude)/1.8));
    }
    return [sample(-.2,.5),sample(.2,.5),sample(-.2,-.5),sample(.2,-.5)] as const;
  }
  return { data: result, vehicleShade };
}
