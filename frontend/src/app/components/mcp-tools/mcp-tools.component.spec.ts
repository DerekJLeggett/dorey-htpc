import '@angular/compiler';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { McpServerConfig, NativeBridgeService } from '../../services/native-bridge.service';
import { McpToolsComponent } from './mcp-tools.component';

const SERVER: McpServerConfig = {
  id: 'epg',
  name: 'EPG tools',
  enabled: true,
  command: 'node',
  args: ['server.mjs'],
  env: { TOKEN: 'abc' },
  allowedTools: ['lookup'],
};

const BUILTIN: McpServerConfig = {
  id: 'thedorey',
  name: 'TheDorey guide & library',
  enabled: true,
  command: 'C:\\Apps\\thedorey.exe',
  args: ['--mcp-server', '--db', 'thedorey.db', '--recordings', 'recs'],
  env: {},
  allowedTools: ['epg_now', 'epg_search', 'list_recordings', 'search_recordings'],
};

function bridgeStub(overrides: Record<string, unknown> = {}) {
  return {
    isDesktop: true,
    mcpServersLoad: vi.fn(async () => [SERVER]),
    mcpServersSave: vi.fn(async () => true),
    mcpServerDiscover: vi.fn(async () => ({
      serverName: 'epg-fixture',
      protocolVersion: '2026-07-28',
      tools: [
        { alias: 'epg__lookup', name: 'lookup', description: 'Look up a programme', readOnly: true },
        { alias: 'epg__add', name: 'add', description: null, readOnly: true },
      ],
    })),
    // The app's own server: the binary re-entered as --mcp-server.
    mcpBuiltinServer: vi.fn(async () => ({ ...BUILTIN })),
    ollamaMcpChat: vi.fn(async () => ({
      answer: 'News at 5 is on KTVK.',
      steps: [
        { tool: 'epg__lookup', args: '{"query":"news"}', ok: true, result: 'KTVK 5pm News' },
      ],
      servers: ['EPG tools'],
      serverErrors: [],
      stopReason: 'answered',
    })),
    ...overrides,
  };
}

async function createComponent(bridge: ReturnType<typeof bridgeStub>) {
  // Reset first: a test that needs two component instances (a different
  // allowlist each) would otherwise fail on the second configure.
  TestBed.resetTestingModule();
  await TestBed.configureTestingModule({
    imports: [McpToolsComponent],
    providers: [{ provide: NativeBridgeService, useValue: bridge }],
  }).compileComponents();
  const fixture = TestBed.createComponent(McpToolsComponent);
  return { fixture, component: fixture.componentInstance };
}

beforeEach(() => {
  TestBed.resetTestingModule();
});

describe('McpToolsComponent', () => {
  it('loads configured servers on the desktop', async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();
    expect(bridge.mcpServersLoad).toHaveBeenCalledOnce();
    expect(component.servers()).toEqual([SERVER]);
    expect(component.loading()).toBe(false);
  });

  /// The panel is where someone decides whether to grant these tools at all,
  /// so it says what they ANSWER: the library tools explain a failure in the
  /// app's own words, which is the reason to wire them up.
  it('says the recording tools carry the app\'s own cause', async () => {
    const { fixture, component } = await createComponent(bridgeStub());
    await component.ngOnInit();
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('cause');
    expect(text).toContain('a partial of its airing');
    expect(text).toContain('stopped from outside');
  });

  it('stays inert in a plain browser (no shell, no server list)', async () => {
    const browser = bridgeStub({ isDesktop: false });
    const { component } = await createComponent(browser);
    await component.ngOnInit();
    expect(browser.mcpServersLoad).not.toHaveBeenCalled();
    expect(component.servers()).toEqual([]);
    expect(component.loading()).toBe(false);
  });

  it('parses the editor into a server config and persists it', async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();

    component.startAdd();
    component.patchDraft('name', 'My Tools');
    component.patchDraft('command', 'npx');
    component.patchDraft('argsText', '-y\n@scope/server\n');
    component.patchDraft('envText', 'TOKEN=abc\n');
    component.patchDraft('allowedText', 'lookup, add, lookup');
    await component.save();

    expect(bridge.mcpServersSave).toHaveBeenCalledWith([
      SERVER,
      {
        id: 'my-tools',
        name: 'My Tools',
        enabled: true,
        command: 'npx',
        args: ['-y', '@scope/server'],
        env: { TOKEN: 'abc' },
        allowedTools: ['lookup', 'add'],
      },
    ]);
    expect(component.draft()).toBeNull();
    expect(component.notice()).toContain('Saved');
  });

  it('rejects a malformed env line before touching the shell', async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();
    component.startAdd();
    component.patchDraft('name', 'Bad env');
    component.patchDraft('command', 'node');
    component.patchDraft('envText', 'NOT_ASSIGNMENT');
    await component.save();
    expect(bridge.mcpServersSave).not.toHaveBeenCalled();
    expect(component.error()).toContain('KEY=VALUE');
  });

  it('discovers tools and updates the allowlist from checkboxes', async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();
    component.startAdd();
    component.patchDraft('name', 'EPG tools');
    component.patchDraft('command', 'node');
    component.patchDraft('argsText', 'server.mjs');

    await component.discover();
    expect(bridge.mcpServerDiscover).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'epg-tools', command: 'node', args: ['server.mjs'] }),
    );
    expect(component.discovered().map((t) => t.name)).toEqual(['lookup', 'add']);
    expect(component.notice()).toContain('offers 2 tool');

    component.toggleTool('lookup', true);
    expect(component.draft()?.allowedText).toBe('lookup');
    component.toggleTool('add', true);
    expect(component.draft()?.allowedText).toBe('lookup, add');
    component.toggleTool('lookup', false);
    expect(component.draft()?.allowedText).toBe('add');

    // "*" is the explicit all-tools opt-in and disables the checkboxes.
    component.setAllowAll(true);
    expect(component.allowAll()).toBe(true);
    expect(component.draft()?.allowedText).toBe('*');

    // Discovery failure is shown, not swallowed.
    bridge.mcpServerDiscover.mockRejectedValueOnce("cannot spawn 'node': not found");
    await component.discover();
    expect(component.discovered()).toEqual([]);
    expect(component.error()).toContain('not found');
  });

  it("adds the app's own server with its own tools", async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();
    expect(component.hasBuiltin()).toBe(false);

    await component.installBuiltin();

    // Twice on purpose: the page asks what this build grants when it loads
    // (the staleness hint), then the button asks again to install it.
    expect(bridge.mcpBuiltinServer).toHaveBeenCalledTimes(2);
    expect(bridge.mcpServersSave).toHaveBeenCalledWith([SERVER, BUILTIN]);
    expect(component.hasBuiltin()).toBe(true);
    expect(component.notice()).toContain('Added TheDorey');
    expect(component.busy()).toBeNull();
  });

  it('renders the built-in server button, and refreshes its label once added', async () => {
    const bridge = bridgeStub();
    const { fixture, component } = await createComponent(bridge);
    await component.ngOnInit();
    fixture.detectChanges();

    const button = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes("TheDorey's own tools"));
    expect(button()?.textContent).toContain("Use TheDorey's own tools");

    await component.installBuiltin();
    fixture.detectChanges();
    expect(button()?.textContent).toContain("Refresh TheDorey's own tools");
  });

  it("refreshes the built-in server's path but keeps it disabled if the user said so", async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();
    await component.installBuiltin();
    await component.toggleEnabled(component.servers().find((s) => s.id === 'thedorey')!);
    expect(component.servers().find((s) => s.id === 'thedorey')?.enabled).toBe(false);

    // A new install moves the binary; refreshing must not resurrect it or
    // duplicate the entry.
    (bridge.mcpBuiltinServer as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...BUILTIN,
      command: 'C:\\Apps\\v2\\thedorey.exe',
    });
    await component.installBuiltin();

    const builtins = component.servers().filter((s) => s.id === 'thedorey');
    expect(builtins).toHaveLength(1);
    expect(builtins[0].command).toBe('C:\\Apps\\v2\\thedorey.exe');
    expect(builtins[0].enabled).toBe(false);
    expect(component.notice()).toContain('Refreshed');
  });

  it('flags a built-in allowlist that predates the tools this build ships', async () => {
    // The stored entry is a snapshot from the last press (four tools); this
    // binary grants thirteen, so two of them are silently withheld.
    const fresh: McpServerConfig = {
      ...BUILTIN,
      allowedTools: [...BUILTIN.allowedTools, 'organize_recordings', 'report_capture_failure'],
    };
    const bridge = bridgeStub({
      mcpServersLoad: vi.fn(async () => [{ ...BUILTIN }]),
      mcpBuiltinServer: vi.fn(async () => ({ ...fresh })),
    });
    const { fixture, component } = await createComponent(bridge);
    await component.ngOnInit();
    expect(component.builtinMissingTools()).toEqual([
      'organize_recordings',
      'report_capture_failure',
    ]);

    fixture.detectChanges();
    const stale = (fixture.nativeElement as HTMLElement).querySelector('.mcp-stale');
    expect(stale?.textContent).toContain('organize_recordings');

    // The offered update is the SAME refresh path: the fresh config, the same
    // id, the user's Enabled choice kept, no duplicate entry.
    await component.installBuiltin();
    expect(component.builtinMissingTools()).toEqual([]);
    expect(component.servers().filter((s) => s.id === 'thedorey')).toHaveLength(1);
    expect(
      component.servers().find((s) => s.id === 'thedorey')?.allowedTools,
    ).toContain('organize_recordings');
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.mcp-stale')).toBeNull();
  });

  it('stays quiet when the built-in allowlist is current, absent, or "*"', async () => {
    // Current: nothing to offer.
    const current = bridgeStub({
      mcpServersLoad: vi.fn(async () => [{ ...BUILTIN }]),
      mcpBuiltinServer: vi.fn(async () => ({ ...BUILTIN })),
    });
    const first = await createComponent(current);
    await first.component.ngOnInit();
    expect(first.component.builtinMissingTools()).toEqual([]);

    // "*" already covers whatever the next release adds.
    const all = bridgeStub({
      mcpServersLoad: vi.fn(async () => [{ ...BUILTIN, allowedTools: ['*'] }]),
    });
    const second = await createComponent(all);
    await second.component.ngOnInit();
    expect(second.component.builtinMissingTools()).toEqual([]);

    // Not added yet: there is no stale allowlist, only an absent server (the
    // button offers to add it).
    const absent = bridgeStub();
    const third = await createComponent(absent);
    await third.component.ngOnInit();
    expect(third.component.hasBuiltin()).toBe(false);
    expect(third.component.builtinMissingTools()).toEqual([]);

    // A shell that cannot answer leaves the hint off instead of throwing.
    const broken = bridgeStub({
      mcpServersLoad: vi.fn(async () => [{ ...BUILTIN }]),
      mcpBuiltinServer: vi.fn(async () => {
        throw 'no such command';
      }),
    });
    const fourth = await createComponent(broken);
    await fourth.component.ngOnInit();
    expect(fourth.component.builtinMissingTools()).toEqual([]);
    expect(fourth.component.error()).toBeNull();
  });

  it('enables/disables and removes servers through the same validated save', async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();

    await component.toggleEnabled(SERVER);
    expect(bridge.mcpServersSave).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: 'epg', enabled: false }),
    ]);
    expect(component.servers()[0].enabled).toBe(false);

    await component.remove(SERVER);
    expect(bridge.mcpServersSave).toHaveBeenLastCalledWith([]);
    expect(component.servers()).toEqual([]);
  });

  it('asks with tools and renders the step ledger; surfaces a chat failure', async () => {
    const bridge = bridgeStub();
    const { component } = await createComponent(bridge);
    await component.ngOnInit();

    component.question.set('What is on tonight?');
    await component.ask();
    expect(bridge.ollamaMcpChat).toHaveBeenCalledWith('What is on tonight?');
    expect(component.result()?.answer).toContain('News at 5');
    expect(component.result()?.steps[0].ok).toBe(true);
    expect(component.askError()).toBeNull();

    bridge.ollamaMcpChat.mockRejectedValueOnce('No MCP tools are enabled — add a server.');
    await component.ask();
    expect(component.result()).toBeNull();
    expect(component.askError()).toContain('No MCP tools are enabled');
  });
});
