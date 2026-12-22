import test from 'node:test';
import assert from 'node:assert/strict';
import {racePasses} from './drive-circuit.mjs';

const route = [[0,-30],[0,0],[30,0]].map(([x,y])=>({lat:y/111320,lon:x/111320}));
const car = (name,x,y,heading,lap=0)=>[name,y/111320,x/111320,15,heading,lap,0,0];
const start = [1,[car('A',0,-15,0),car('B',-4,-8,0)]];
const entry = [2,[car('A',1,-3,25),car('B',-4,3,32)]];
const apex = [3,[car('A',2,-2,43),car('B',-4,3,38)]];
const clear = [4,[car('A',7,-1,80),car('B',1,4,70)]];

test('requires a change of order while both are turning, then full clearance',()=>{
  const [pass]=racePasses(route,[[start,entry,clear],[entry,apex]]);
  assert.equal(pass.corner.tick,3);
  assert.equal(pass.driver,'A');
  assert.deepEqual(racePasses(route,[[start,entry,apex]]),[]);
});

test('a straight pass, missing crossing tick or lap reset cannot earn corner credit',()=>{
  const straight=[3,[car('A',2,-2,0),car('B',-4,3,0)]];
  assert.equal(racePasses(route,[[start,entry,straight,clear]])[0].corner,undefined);
  assert.equal(racePasses(route,[[start,apex,clear]])[0].corner,undefined);
  const reset=[4,[car('A',7,-1,80,1),car('B',1,4,70)]];
  assert.deepEqual(racePasses(route,[[start,entry,apex,reset]]),[]);
});
