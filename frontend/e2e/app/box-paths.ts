import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * Where the MEASURED box keeps its app data.
 *
 * Two specs seed a row through the gateway's `plugin:sql` and must name the
 * database by an ABSOLUTE path. On a remote gate that path is the BOX's, and
 * neither obvious way to learn it survives a Windows deploy box: Git Bash
 * rewrites an env value into `C:\Program Files\Git\home\…` (so
 * `THEDOREY_APP_DATA=/home/user/…` arrives as a path that exists nowhere —
 * bench 2026-12-03, `plugin:sql|execute` answering 500 from a build that never
 * touched either page), and `path.join` on Windows would turn a Linux path into
 * `\home\derek\…` even once the value were right.
 *
 * So the deploy writes the target's own answer to `<frontend>/.e2e-remote.json`
 * (`{appUrl, appData}`) and this reads it. The file is only honoured for the
 * origin the run is driving, so a leftover document cannot misdirect a local
 * run; with no file the publish-time env (a Linux gate box) and finally this
 * machine's default apply, in that order.
 */
const REMOTE_BOX_FILE = 'e2e-remote.json';

/** The origin this run drives, as `playwright.remote.config.ts` resolves it. */
export function targetUrl(): string {
  return (process.env['THEDOREY_APP_URL'] ?? 'http://127.0.0.1:8780').replace(/\/+$/, '');
}

/** The box's app-data directory, without a trailing separator. */
export function appDataDir(appUrl: string = targetUrl()): string {
  try {
    const doc = JSON.parse(
      readFileSync(`${process.cwd()}/${REMOTE_BOX_FILE}`, 'utf8'),
    ) as { appUrl?: string; appData?: string };
    if (doc.appData && (doc.appUrl ?? '').replace(/\/+$/, '') === appUrl) {
      return doc.appData.replace(/[\\/]+$/, '');
    }
  } catch {
    /* no gate record: fall through to the env and this machine */
  }
  const fromEnv = process.env['THEDOREY_APP_DATA'];
  if (fromEnv) {
    return fromEnv.replace(/[\\/]+$/, '');
  }
  return `${homedir().replace(/\\/g, '/').replace(/\/+$/, '')}/.local/share/com.leggett.thedorey`;
}

/**
 * The store's URI for the `plugin:sql` calls.
 *
 * Joined with `/` on purpose: the path belongs to the BOX (Linux) whichever
 * machine runs the suite, and SQLite accepts forward slashes everywhere.
 */
export function boxDbUri(appUrl: string = targetUrl()): string {
  return `sqlite:${appDataDir(appUrl)}/thedorey.db`;
}
