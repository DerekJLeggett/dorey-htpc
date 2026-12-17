import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * The mail row against the LIVE app.
 *
 * The row's whole value is that it agrees with the machine: a page that says
 * "configured" over a shell reporting no password file is worse than no row at
 * all. The command is read-only and LAN-reachable, so this runs from a browser
 * tab like the TV does — and it must never render a secret, because it is never
 * given one (the password file is a path and a mode, not a value).
 */

interface MailStatus {
  client: string | null;
  configPath: string;
  configPresent: boolean;
  gmail: boolean;
  secretPath: string;
  secretPresent: boolean;
  secretPrivate: boolean | null;
  secretMode: string | null;
  addressSet: boolean;
  ready: boolean;
  note: string;
}

async function mailStatus(request: APIRequestContext): Promise<MailStatus | null> {
  try {
    const res = await request.post('/__lan/ipc/mail_status', { data: {} });
    if (!res.ok()) return null;
    return (await res.json()) as MailStatus;
  } catch {
    return null;
  }
}

test.describe('Mail row', () => {
  test('About agrees with the shell about the box mail setup', async ({ page, request }) => {
    const shell = await mailStatus(request);
    test.skip(shell === null, 'this host has no mail_status command (a build before the row)');

    await page.goto('/about?tab=connection');
    const row = page.locator('#mail-status');
    await expect(row).toBeVisible();
    await expect(row).toContainText('Mail (neomutt)');

    // Half by half, so a wrong half names itself instead of failing on a blob.
    if (shell!.client) {
      await expect(row).toContainText(shell!.client);
    } else {
      await expect(row).toContainText('not installed');
      await expect(row).toContainText('apt install neomutt');
    }
    if (!shell!.configPresent) {
      await expect(row).toContainText('no ~/.muttrc');
    } else if (!shell!.gmail) {
      await expect(row).toContainText('does not point at Gmail');
    }
    if (!shell!.secretPresent) {
      await expect(row).toContainText('no password file');
    } else if (shell!.secretMode) {
      await expect(row).toContainText(`password file mode ${shell!.secretMode}`);
    }

    // The sentence under it is the shell's, not a page-local guess.
    await expect(row).toContainText(shell!.note);

    // Read-only: nothing on the row can send, read or reveal anything, and a
    // secret value is never part of the payload in the first place.
    await expect(row.getByRole('button', { name: /Recheck/ })).toBeVisible();
    await expect(row).not.toContainText(/password\s*[:=]\s*\S/i);
  });
});
