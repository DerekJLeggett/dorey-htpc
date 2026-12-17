// The controls line: a pad is named by its buttons, a keyboard by its keys.
//
// The page already reads the standard W3C mapping, so this is the sentence that
// has to agree with `readGamepad`: left stick steer and pedals, A fire, Y turret,
// B jump, the right stick look, the D-pad view. A line that named Space to a
// driver holding a controller is the failure this test exists for.
import test from 'node:test';
import assert from 'node:assert/strict';

import { controlsLine } from '../src/app/services/drive.util.ts';

test('a keyboard is named by keys', () => {
  const line = controlsLine(false);
  for (const key of ['W/S', 'A/D', 'Space', 'T turret', 'J jump', 'Q/E', '↑/↓']) {
    assert.ok(line.includes(key), `the key line is missing ${key}: ${line}`);
  }
  // A pad's face button is not a keyboard instruction.
  assert.ok(!line.includes('Right stick'), line);
});

test('a pad is named by its buttons, not by keys it cannot press', () => {
  const line = controlsLine(true);
  for (const button of ['Left stick', 'LT/RT', 'A fire', 'Y turret', 'B jump', 'Right stick', 'D-pad']) {
    assert.ok(line.includes(button), `the pad line is missing ${button}: ${line}`);
  }
  for (const key of ['Space', 'W/S', 'Q/E', '↑/↓']) {
    assert.ok(!line.includes(key), `the pad line still says ${key}: ${line}`);
  }
});
