import { Component, OnInit, computed, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';

import {
  McpChatResult,
  McpServerConfig,
  McpToolInfo,
  NativeBridgeService,
} from '../../services/native-bridge.service';
import { missingBuiltinTools } from '../../services/mcp-allowlist.util';

/** Editor state; args/env/allowlist are text until Save parses them. */
interface McpDraft {
  id: string;
  name: string;
  command: string;
  argsText: string;
  envText: string;
  allowedText: string;
}

/** Fixed id of the app's own server (shell-side `mcp_builtin_server`). */
const BUILTIN_ID = 'thedorey';

const emptyDraft = (): McpDraft => ({
  id: '',
  name: '',
  command: '',
  argsText: '',
  envText: '',
  allowedText: '',
});

/**
 * About → MCP tools. The app is the MCP host (Ollama cannot be one): it
 * spawns local stdio servers for the duration of a question and passes their
 * tools to the model. This panel is the consent surface — a server is inert
 * until enabled AND its tools are named here.
 */
@Component({
  selector: 'app-mcp-tools',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './mcp-tools.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./mcp-tools.component.css'],
})
export class McpToolsComponent implements OnInit {
  private readonly bridge = inject(NativeBridgeService);
  readonly isDesktop = this.bridge.isDesktop;

  readonly servers = signal<McpServerConfig[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  /** Non-null while an async server action is in flight. */
  readonly busy = signal<string | null>(null);

  readonly draft = signal<McpDraft | null>(null);
  readonly editingId = signal<string | null>(null);
  readonly discovered = signal<McpToolInfo[]>([]);
  readonly discovering = signal(false);

  readonly question = signal('');
  readonly asking = signal(false);
  readonly result = signal<McpChatResult | null>(null);
  readonly askError = signal<string | null>(null);

  /** Id of the app's own server, for the template's stale-allowlist hint. */
  readonly builtinId = BUILTIN_ID;
  /**
   * What THIS build's own server would grant (a config build, not a spawn).
   * The stored entry's allowlist is a snapshot from the last press, so a
   * release that adds a tool silently withholds it until it is updated.
   */
  private readonly builtinFresh = signal<McpServerConfig | null>(null);

  /** The app's own server is already configured (its id is fixed). */
  readonly hasBuiltin = computed(() => this.servers().some((s) => s.id === BUILTIN_ID));

  /**
   * Tools the current build offers that the stored allowlist does not grant
   * yet. Empty for a server that is absent, up to date, or set to `*` (which
   * already covers whatever the next release adds).
   */
  readonly builtinMissingTools = computed(() =>
    // The rule lives in `mcp-allowlist.util.ts`: About's start-up line reads the
    // same one, so the page and this panel cannot disagree about how many tools
    // an install is missing.
    missingBuiltinTools(
      this.builtinFresh(),
      this.servers().find((s) => s.id === BUILTIN_ID) ?? null,
    ),
  );

  readonly allowAll = computed(() =>
    (this.draft()?.allowedText ?? '')
      .split(',')
      .map((s) => s.trim())
      .includes('*'),
  );

  async ngOnInit(): Promise<void> {
    if (!this.isDesktop) {
      this.loading.set(false);
      return;
    }
    await this.reload();
  }

  async reload(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      this.servers.set((await this.bridge.mcpServersLoad()) ?? []);
      await this.loadBuiltinFresh();
    } catch (e) {
      this.error.set(
        typeof e === 'string' ? e : 'Could not read the MCP server config.',
      );
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Ask the shell what its own server grants today. Opening About must not
   * spawn a child, and this does not — it only builds the config — so the
   * comparison against the stored entry is safe on every load. A failure
   * (older shell, no answer) simply leaves the hint off.
   */
  private async loadBuiltinFresh(): Promise<void> {
    try {
      this.builtinFresh.set(await this.bridge.mcpBuiltinServer());
    } catch {
      this.builtinFresh.set(null);
    }
  }

  /**
   * Add (or refresh) the app's OWN MCP server: the same binary re-entered as
   * `--mcp-server`, which reads the guide and the recordings library and can
   * organize the library (dry run unless asked otherwise) or file a failed
   * capture as a defect. It is the one server that needs no install, and
   * refreshing it re-resolves the binary path after an app update and picks up
   * newly added tools. A user's Disable choice is kept.
   */
  async installBuiltin(): Promise<void> {
    if (this.busy()) return;
    this.busy.set('builtin');
    this.error.set(null);
    this.notice.set(null);
    try {
      const config = await this.bridge.mcpBuiltinServer();
      const existing = this.servers().find((s) => s.id === config.id);
      const next = existing
        ? this.servers().map((s) => (s.id === config.id ? { ...config, enabled: s.enabled } : s))
        : [...this.servers(), config];
      await this.bridge.mcpServersSave(next);
      this.servers.set(next);
      this.builtinFresh.set(config);
      this.notice.set(
        existing
          ? `Refreshed ${config.name} — ${config.allowedTools.length} tool(s).`
          : `Added ${config.name} — ${config.allowedTools.length} tool(s).`,
      );
    } catch (e) {
      this.error.set(
        typeof e === 'string' ? e : 'Could not add the built-in MCP server.',
      );
    } finally {
      this.busy.set(null);
    }
  }

  startAdd(): void {
    this.editingId.set(null);
    this.draft.set(emptyDraft());
    this.discovered.set([]);
    this.notice.set(null);
    this.error.set(null);
  }

  startEdit(server: McpServerConfig): void {
    this.editingId.set(server.id);
    this.draft.set({
      id: server.id,
      name: server.name,
      command: server.command,
      argsText: server.args.join('\n'),
      envText: Object.entries(server.env)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
      allowedText: server.allowedTools.join(', '),
    });
    this.discovered.set([]);
    this.notice.set(null);
    this.error.set(null);
  }

  cancelEdit(): void {
    this.draft.set(null);
    this.editingId.set(null);
    this.discovered.set([]);
  }

  patchDraft(key: keyof McpDraft, value: string): void {
    this.draft.update((draft) => (draft ? { ...draft, [key]: value } : draft));
  }

  toggleTool(name: string, checked: boolean): void {
    const draft = this.draft();
    if (!draft) return;
    const current = this.parseAllowed(draft.allowedText).filter((t) => t !== '*');
    const next = checked
      ? [...current.filter((t) => t !== name), name]
      : current.filter((t) => t !== name);
    this.draft.update((d) => (d ? { ...d, allowedText: next.join(', ') } : d));
  }

  toolChecked(name: string): boolean {
    return this.allowAll() || this.parseAllowed(this.draft()?.allowedText ?? '').includes(name);
  }

  setAllowAll(checked: boolean): void {
    this.draft.update((d) =>
      d ? { ...d, allowedText: checked ? '*' : '' } : d,
    );
  }

  private parseAllowed(text: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of text.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  }

  private parseArgs(text: string): string[] {
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  private parseEnv(text: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const eq = line.indexOf('=');
      if (eq <= 0) {
        throw new Error(`Environment lines must be KEY=VALUE (got "${line}")`);
      }
      env[line.slice(0, eq).trim()] = line.slice(eq + 1);
    }
    return env;
  }

  /** Stable id from the display name; server ids prefix tool names. */
  private slug(name: string): string {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    return slug || `server-${Date.now().toString(36)}`;
  }

  private draftConfig(): McpServerConfig {
    const draft = this.draft();
    if (!draft) throw new Error('No server is being edited');
    if (!draft.name.trim()) throw new Error('Give the server a display name.');
    if (!draft.command.trim()) throw new Error('The server needs a command to run.');
    const id = (draft.id.trim() || this.slug(draft.name)).replace(/[^a-zA-Z0-9_-]/g, '-');
    return {
      id,
      name: draft.name.trim(),
      enabled: true,
      command: draft.command.trim(),
      args: this.parseArgs(draft.argsText),
      env: this.parseEnv(draft.envText),
      allowedTools: this.parseAllowed(draft.allowedText),
    };
  }

  /**
   * Spawn the draft server once and list its tools. This is also a live
   * sanity check of the command before any tool is granted.
   */
  async discover(): Promise<void> {
    if (this.discovering()) return;
    this.error.set(null);
    this.notice.set(null);
    this.discovering.set(true);
    try {
      const config = this.draftConfig();
      const found = await this.bridge.mcpServerDiscover(config);
      this.discovered.set(found.tools);
      this.notice.set(
        `${found.serverName ?? config.name} speaks MCP ${found.protocolVersion ?? '?'} and offers ${found.tools.length} tool(s).`,
      );
    } catch (e) {
      this.discovered.set([]);
      this.error.set(
        typeof e === 'string' ? e : 'Could not start that MCP server.',
      );
    } finally {
      this.discovering.set(false);
    }
  }

  async save(): Promise<void> {
    if (this.busy()) return;
    this.error.set(null);
    this.notice.set(null);
    let config: McpServerConfig;
    try {
      config = this.draftConfig();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
      return;
    }
    // Editing keeps the server's enabled state (the separate toggle owns it).
    const editingId = this.editingId();
    const existing = this.servers().find((s) => s.id === editingId);
    if (existing) config.enabled = existing.enabled;
    const next = existing
      ? this.servers().map((s) => (s.id === editingId ? config : s))
      : [...this.servers(), config];
    this.busy.set('save');
    try {
      await this.bridge.mcpServersSave(next);
      this.servers.set(next);
      this.notice.set(`Saved ${config.name}.`);
      this.cancelEdit();
    } catch (e) {
      this.error.set(typeof e === 'string' ? e : 'Could not save the MCP config.');
    } finally {
      this.busy.set(null);
    }
  }

  async toggleEnabled(server: McpServerConfig): Promise<void> {
    if (this.busy()) return;
    const next = this.servers().map((s) =>
      s.id === server.id ? { ...s, enabled: !s.enabled } : s,
    );
    this.busy.set(server.id);
    this.error.set(null);
    try {
      await this.bridge.mcpServersSave(next);
      this.servers.set(next);
    } catch (e) {
      this.error.set(typeof e === 'string' ? e : 'Could not update the server.');
    } finally {
      this.busy.set(null);
    }
  }

  async remove(server: McpServerConfig): Promise<void> {
    if (this.busy()) return;
    const next = this.servers().filter((s) => s.id !== server.id);
    this.busy.set(server.id);
    this.error.set(null);
    try {
      await this.bridge.mcpServersSave(next);
      this.servers.set(next);
      if (this.editingId() === server.id) this.cancelEdit();
      this.notice.set(`Removed ${server.name}.`);
    } catch (e) {
      this.error.set(typeof e === 'string' ? e : 'Could not remove the server.');
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * One question with every enabled, allowlisted tool. The shell owns the
   * loop and returns the answer plus a per-step ledger (shown so the user can
   * see exactly which server ran what).
   */
  async ask(): Promise<void> {
    if (this.asking()) return;
    const question = this.question().trim();
    if (!question) return;
    this.asking.set(true);
    this.askError.set(null);
    this.result.set(null);
    try {
      this.result.set(await this.bridge.ollamaMcpChat(question));
    } catch (e) {
      this.askError.set(
        typeof e === 'string' ? e : 'MCP chat failed — is Ollama running?',
      );
    } finally {
      this.asking.set(false);
    }
  }
}
