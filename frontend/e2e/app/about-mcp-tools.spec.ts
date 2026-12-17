import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * About → MCP tools against the LIVE app. The panel compares the stored entry
 * for the app's own server against what THIS build grants, because the
 * allowlist is a snapshot from the last press: a release that adds a tool
 * would otherwise withhold it silently (the builtin server gained
 * `organize_recordings` and `report_capture_failure` that way).
 *
 * This spec MUTATES the app's own MCP config (that is the thing under test),
 * so it saves the original first and puts it back in `finally` — a failure
 * must not leave the host with a trimmed allowlist.
 */

interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  allowedTools: string[];
}

const BUILTIN_ID = 'thedorey';

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

const saveServers = (request: APIRequestContext, servers: McpServerConfig[]) =>
  ipc<boolean>(request, 'mcp_servers_save', { servers });

test.describe('About → MCP tools', () => {
  // Both cases rewrite the same config file, and the suite runs fullyParallel:
  // serialise this file so one test's trim cannot land inside the other's
  // assertion window.
  test.describe.configure({ mode: 'serial' });

  test('offers the tools this build added, and applies them', async ({ page, request }) => {
    const original = await ipc<McpServerConfig[]>(request, 'mcp_servers_load');
    const stored = original.find((s) => s.id === BUILTIN_ID);
    test.skip(!stored, "the app's own MCP server is not configured on this host");
    const baseline = [...stored!.allowedTools];

    try {
      const fresh = await ipc<McpServerConfig>(request, 'mcp_builtin_server');
      const trimmed = fresh.allowedTools.slice(0, 4);
      const missing = fresh.allowedTools.filter((tool) => !trimmed.includes(tool));
      expect(missing.length, 'this build ships more tools than the trimmed set').toBeGreaterThan(0);

      // Pretend the entry predates the tools this build ships.
      await saveServers(
        request,
        original.map((s) => (s.id === BUILTIN_ID ? { ...s, allowedTools: trimmed } : s)),
      );

      await page.goto('/about');
      // The panel lives in the Connection & Storage tab, not on the About tab.
      await page.getByRole('tab', { name: /connection/i }).click();

      const stale = page.locator('.mcp-stale');
      await expect(stale).toBeVisible({ timeout: 25_000 });
      await expect(stale).toContainText('does not grant yet');
      await expect(stale).toContainText(`${missing.length} tool(s)`);
      await expect(stale).toContainText(missing[0]);

      await page.getByRole('button', { name: 'Update allowlist' }).click();
      await expect(page.locator('.mcp-stale')).toHaveCount(0);

      // The update went through the shell, not just the DOM.
      const after = await ipc<McpServerConfig[]>(request, 'mcp_servers_load');
      const updated = after.filter((s) => s.id === BUILTIN_ID);
      expect(updated, 'the entry is refreshed, never duplicated').toHaveLength(1);
      expect(updated[0].allowedTools).toEqual(fresh.allowedTools);
    } finally {
      await saveServers(
        request,
        (await ipc<McpServerConfig[]>(request, 'mcp_servers_load')).map((s) =>
          s.id === BUILTIN_ID ? { ...s, allowedTools: baseline } : s,
        ),
      );
    }
  });

  test('says nothing about a stale allowlist when it is current', async ({ page, request }) => {
    const servers = await ipc<McpServerConfig[]>(request, 'mcp_servers_load');
    const stored = servers.find((s) => s.id === BUILTIN_ID);
    test.skip(!stored, "the app's own MCP server is not configured on this host");

    const fresh = await ipc<McpServerConfig>(request, 'mcp_builtin_server');
    await saveServers(
      request,
      servers.map((s) => (s.id === BUILTIN_ID ? { ...s, allowedTools: fresh.allowedTools } : s)),
    );

    try {
      await page.goto('/about');
      await page.getByRole('tab', { name: /connection/i }).click();
      await expect(page.locator('.mcp-server').first()).toBeVisible({ timeout: 25_000 });
      await expect(page.locator('.mcp-stale')).toHaveCount(0);
    } finally {
      await saveServers(
        request,
        (await ipc<McpServerConfig[]>(request, 'mcp_servers_load')).map((s) =>
          s.id === BUILTIN_ID ? { ...s, allowedTools: stored!.allowedTools } : s,
        ),
      );
    }
  });
});
