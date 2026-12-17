/**
 * Arrow-key rules for the EPG grid.
 *
 * The grid is two-dimensional: rows are STATIONS (the sticky channel column)
 * and columns are SHOW CELLS (a show spanning three half-hours is ONE cell).
 * Getting this wrong is what made the guide feel broken on a remote: the old
 * handler bounded columns by the half-hour segment count, so Right walked the
 * selection into cells that do not exist (the highlight simply disappeared),
 * and a row with no guide data has no show cells at all.
 *
 * Edges are deliberately UNHANDLED rather than clamped at the top/bottom: Up
 * at the first station, Down at the last, and Left on the channel column hand
 * the key back to the shell so the header and kiosk bar stay reachable (see
 * `app.ts`'s spatial navigation). Every other key stays inside the guide.
 */
export interface EpgSelection {
  row: number;
  /** Show-cell index within the row (merged slots, not half hour segments). */
  col: number;
  /** True while the sticky channel column (the station) is selected. */
  onChannel: boolean;
}

export interface EpgNavStep {
  selection: EpgSelection;
  /** False = the grid does not consume the key; the shell takes it. */
  handled: boolean;
}

/**
 * @param rowSlots Show-cell count for each station row, in display order.
 *   `0` means the row is a guide gap (the template renders one honest
 *   "No guide data" cell), so there is nothing to move onto horizontally.
 */
export function nextEpgSelection(
  current: EpgSelection,
  key: string,
  rowSlots: number[],
): EpgNavStep {
  const rows = rowSlots.length;
  if (rows === 0) {
    return { selection: current, handled: false };
  }

  const row = Math.min(Math.max(current.row, 0), rows - 1);
  let col = Math.max(current.col, 0);
  let onChannel = current.onChannel;

  switch (key) {
    case 'ArrowUp':
      if (row === 0) {
        return { selection: current, handled: false };
      }
      return settle(row - 1, col, onChannel, rowSlots);
    case 'ArrowDown':
      if (row >= rows - 1) {
        return { selection: current, handled: false };
      }
      return settle(row + 1, col, onChannel, rowSlots);
    case 'ArrowLeft':
      if (onChannel) {
        // Already the left-most stop: the shell moves focus out.
        return { selection: current, handled: false };
      }
      if (col === 0) {
        return { selection: { row, col: 0, onChannel: true }, handled: true };
      }
      return settle(row, col - 1, false, rowSlots);
    case 'ArrowRight':
      if (onChannel) {
        // A station with no guide data has no show cell to land on; keep the
        // station selected so the arrows still walk the station list.
        if ((rowSlots[row] ?? 0) <= 0) {
          return { selection: { row, col: 0, onChannel: true }, handled: true };
        }
        return settle(row, 0, false, rowSlots);
      }
      return settle(row, col + 1, false, rowSlots);
    default:
      return { selection: current, handled: false };
  }
}

/** Clamp a candidate position onto cells that actually exist. */
function settle(
  row: number,
  col: number,
  onChannel: boolean,
  rowSlots: number[],
): EpgNavStep {
  const slots = rowSlots[row] ?? 0;
  if (slots <= 0) {
    // No show cells in this row (guide gap): the station stays selected.
    return { selection: { row, col: 0, onChannel: true }, handled: true };
  }
  if (onChannel) {
    return { selection: { row, col: 0, onChannel: true }, handled: true };
  }
  return {
    selection: { row, col: Math.min(Math.max(col, 0), slots - 1), onChannel: false },
    handled: true,
  };
}
