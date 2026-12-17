/**
 * What the shell can say about the box behind the UI — the header's status
 * chip. Every field is optional in practice: a plain browser has no shell to
 * answer, and even a shell may have no thermal zone, no `/proc/loadavg` or an
 * unreadable volume, in which case that fact is dropped rather than shown as
 * a zero.
 */
/**
 * The IR receiver the About card would name — the same facts, trimmed to what
 * the chip's tooltip says. `enabled`/`missing` are the shell's own answers.
 */
export interface SystemIrStatus {
  device: string;
  name?: string | null;
  protocols: string;
  enabled: string[];
  missing: string[];
  keymapRead: boolean;
}

export interface SystemStatus {
  /** The shell's clock. */
  nowMs: number;
  cores: number;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  /** Package/SoC temperature, Celsius. */
  cpuTempC: number | null;
  /** Free/total bytes on the volume the library writes to. */
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  diskPath: string | null;
  uptimeSecs: number | null;
  /** The receiver to name in the tooltip; absent on a box with none. */
  ir?: SystemIrStatus | null;
  /** Whether the keymap remap is reapplied at boot; absent on an older shell. */
  keymapBoot?: boolean | null;
}

/**
 * One sample of whether the box was free, taken by the shell's watchdog every
 * five minutes (`sched_idle_samples`, a rolling day of them).
 */
export interface IdleSample {
  atMs: number;
  idle: boolean;
}

/** A once-a-day job the shell runs, and where it stands right now. */
export interface NightlyJobStatus {
  /** `feed_sync:2` — stable across renames of the label. */
  key: string;
  /** `RSS feed sync (profile 2)` — the words About prints. */
  label: string;
  /** Not attempted today yet. */
  due: boolean;
  /** When it FIRST found the box busy; null when it is not waiting. */
  waitingSinceMs: number | null;
  /** The UTC day index it last ran; null when it never has. */
  lastDay: number | null;
}

/**
 * What the background gate has been doing: idle windows, the jobs waiting for
 * one, and whether the box is free this second. Read-only (`schedule_status`).
 */
export interface ScheduleStatus {
  idleNow: boolean;
  /** Why it is not free; null when it is. */
  busyReason: string | null;
  samples: IdleSample[];
  /** Share of the sampled day the box was free; null when unsampled. */
  idlePct: number | null;
  jobs: NightlyJobStatus[];
}
