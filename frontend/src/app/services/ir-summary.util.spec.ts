import { describe, expect, it } from 'vitest';

import { irPill } from './ir-summary.util';

type Receiver = {
  device: string;
  name: string | null;
  protocols: string;
  enabled: string[];
  missing: string[];
  keymapRead: boolean;
};

function receiver(over: Partial<Receiver> = {}): Receiver {
  return {
    device: 'rc0',
    name: 'WinTV-dualHD',
    protocols: '[rc-5] nec rc-6',
    enabled: ['rc-5'],
    missing: [],
    keymapRead: true,
    ...over,
  };
}

describe('IR pill', () => {
  it('says the decoder and whether the remap survives a reboot', () => {
    expect(irPill(receiver(), true)).toBe('rc-5 · keymap bound · remap at boot');
    expect(irPill(receiver(), false)).toBe('rc-5 · keymap bound · remap this boot only');
  });

  it('adds no boot claim when the shell cannot answer', () => {
    expect(irPill(receiver(), null)).toBe('rc-5 · keymap bound');
    expect(irPill(receiver(), undefined)).toBe('rc-5 · keymap bound');
  });

  // Surviving a reboot is a fact about the box, not about what this process
  // could read — so it rides an unreadable keymap too (the state the bench is
  // in until the shell's user gets the `input` group).
  it('says the boot half even when the keymap could not be read', () => {
    expect(irPill(receiver({ keymapRead: false }), true)).toBe('rc-5 · remap at boot');
    expect(irPill(receiver({ keymapRead: false, enabled: [] }), true)).toBe(
      '[rc-5] nec rc-6 · remap at boot',
    );
  });

  it('counts the keys a readable keymap lacks', () => {
    expect(irPill(receiver({ missing: ['KEY_ENTER', 'KEY_ESC'] }), true)).toBe(
      '2 key(s) missing · remap at boot',
    );
  });

  it('draws the boot half for the leader only — one unit per box', () => {
    expect(irPill(receiver(), true, false)).toBe('rc-5 · keymap bound');
  });
});
