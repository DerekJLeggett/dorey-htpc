/**
 * A desktop app this box may start (Steam, Steam Link).
 *
 * The list is the SHELL's curated allowlist, not a command from a page: `id` is
 * the only thing `desktop_app_launch` accepts, and a row that is not installed
 * says so instead of offering a press that can only fail.
 */
export interface DesktopApp {
  id: string;
  label: string;
  installed: boolean;
  /** Where it was found, for a person who has to install it somewhere else. */
  path: string | null;
  note: string | null;
}
