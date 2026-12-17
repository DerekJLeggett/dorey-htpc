/**
 * One IR receiver's pill, in the ONE wording both surfaces use.
 *
 * About draws it on the receiver's row and the header chip puts the same
 * sentence in its tooltip, so the remote cannot read two ways depending on
 * where a person looks. The boot half is the shell's `keymapBoot`: a remap
 * lives in the driver, so without the oneshot unit `keymap bound` is true only
 * until the next reboot.
 */
export interface IrSummary {
  device: string;
  name?: string | null;
  protocols: string;
  enabled: string[];
  missing: string[];
  keymapRead: boolean;
}

/**
 * `nec · keymap bound · remap at boot`, `rc-5 · remap at boot`,
 * `2 key(s) missing · remap this boot only`.
 *
 * A shell that cannot answer (`null`/`undefined`) adds no boot claim at all,
 * and the boot half is drawn for the LEADER only: the keymap unit is one per
 * box, so repeating it on a second receiver would say nothing new. It rides an
 * unreadable keymap too — surviving a reboot is a fact about the box, not about
 * what this process could read.
 */
export function irPill(
  ir: IrSummary,
  boot: boolean | null | undefined,
  leader = true,
): string {
  const parts: string[] = [];
  if (!ir.keymapRead) {
    parts.push(ir.enabled.length ? ir.enabled.join(', ') : ir.protocols);
  } else if (!ir.missing.length) {
    parts.push(`${ir.enabled.join(', ') || 'no protocol'} · keymap bound`);
  } else {
    parts.push(`${ir.missing.length} key(s) missing`);
  }
  if (leader && boot != null) {
    parts.push(boot ? 'remap at boot' : 'remap this boot only');
  }
  return parts.join(' · ');
}
