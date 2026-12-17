// The box's mail setup, as the shell reports it. Read-only by design: the app
// has no keychain (so no mail client) and this row only says whether the
// machine's own neomutt + Gmail app-password setup is there and private.

export interface MailStatus {
  /** "NeoMutt 20250510", or null when the binary is not on PATH. */
  client: string | null;
  configPath: string;
  configPresent: boolean;
  /** The config names both Gmail hosts (imap and smtp). */
  gmail: boolean;
  secretPath: string;
  secretPresent: boolean;
  /** false = other users can read it; null = not measurable on this OS. */
  secretPrivate: boolean | null;
  /** Octal mode as read, e.g. "600". */
  secretMode: string | null;
  addressSet: boolean;
  /** Client + Gmail config + a private password file. */
  ready: boolean;
  /** One sentence naming the next thing to fix, or that nothing is wrong. */
  note: string;
}
