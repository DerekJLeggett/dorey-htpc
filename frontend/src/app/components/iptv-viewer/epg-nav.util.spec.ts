import { describe, expect, it } from 'vitest';

import { EpgSelection, nextEpgSelection } from './epg-nav.util';

const at = (row: number, col: number, onChannel = false): EpgSelection => ({
  row,
  col,
  onChannel,
});

// Three stations: the first has four show cells, the second is a guide gap
// (no data at all) and the third has two.
const ROWS = [4, 0, 2];

describe('nextEpgSelection', () => {
  it('walks down through stations with the station column selected', () => {
    expect(nextEpgSelection(at(0, 0, true), 'ArrowDown', ROWS)).toEqual({
      selection: at(1, 0, true),
      handled: true,
    });
    expect(nextEpgSelection(at(1, 0, true), 'ArrowDown', ROWS)).toEqual({
      selection: at(2, 0, true),
      handled: true,
    });
    expect(nextEpgSelection(at(2, 0, true), 'ArrowUp', ROWS)).toEqual({
      selection: at(1, 0, true),
      handled: true,
    });
  });

  it('hands the key back to the shell at the first and last station', () => {
    // The guide is the whole page: clamping here trapped the D-pad and the
    // header was unreachable from the grid.
    expect(nextEpgSelection(at(0, 0, true), 'ArrowUp', ROWS).handled).toBe(false);
    expect(nextEpgSelection(at(2, 1), 'ArrowDown', ROWS).handled).toBe(false);
    expect(nextEpgSelection(at(0, 0, true), 'ArrowLeft', ROWS).handled).toBe(false);
  });

  it('keeps the column inside the row it moved to', () => {
    // Down from a long row into a short one: the old handler kept col 3, no
    // cell matched, and the highlight vanished.
    expect(nextEpgSelection(at(0, 3), 'ArrowDown', [4, 2]).selection).toEqual(at(1, 1));
    expect(nextEpgSelection(at(1, 3), 'ArrowUp', [2, 4]).selection).toEqual(at(0, 1));
  });

  it('keeps a guide-gap station selected instead of jumping into nothing', () => {
    const down = nextEpgSelection(at(0, 2), 'ArrowDown', ROWS);
    expect(down.selection).toEqual(at(1, 0, true));

    const right = nextEpgSelection(at(1, 0, true), 'ArrowRight', ROWS);
    expect(right).toEqual({ selection: at(1, 0, true), handled: true });
  });

  it('steps show-to-show, not half-hour-to-half-hour', () => {
    // A show spanning three slots is ONE cell, so Right from cell 0 is cell 1.
    expect(nextEpgSelection(at(0, 0), 'ArrowRight', ROWS).selection).toEqual(at(0, 1));
    // At the last cell it stays put (the key is consumed, not handed out).
    expect(nextEpgSelection(at(0, 3), 'ArrowRight', ROWS)).toEqual({
      selection: at(0, 3),
      handled: true,
    });
  });

  it('moves between the station column and the first show cell', () => {
    expect(nextEpgSelection(at(0, 0, true), 'ArrowRight', ROWS).selection).toEqual(at(0, 0));
    expect(nextEpgSelection(at(0, 0), 'ArrowLeft', ROWS).selection).toEqual(at(0, 0, true));
    expect(nextEpgSelection(at(0, 2), 'ArrowLeft', ROWS).selection).toEqual(at(0, 1));
  });

  it('ignores keys that are not the D-pad', () => {
    for (const key of ['Enter', 'Escape', 'Tab', 'a']) {
      expect(nextEpgSelection(at(0, 1), key, ROWS).handled).toBe(false);
    }
    expect(nextEpgSelection(at(0, 1), 'ArrowDown', []).handled).toBe(false);
  });
});
