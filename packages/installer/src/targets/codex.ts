import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { BaseTarget } from './base.ts';
import type { InstallOptions, InstallResult } from '../types.ts';

export class CodexTarget extends BaseTarget {
  readonly name = 'codex';

  private pluginEntry(options: InstallOptions): string {
    return path.resolve(
      options.pluginEntryPath ?? fileURLToPath(new URL('../../../../integrations/codex-plugin.mjs', import.meta.url))
    );
  }

  async install(options: InstallOptions): Promise<InstallResult[]> {
    const results: InstallResult[] = [];
    const entryPath = this.pluginEntry(options);

    // 1. Workspace scope: AGENTS.md + .codex/config.json plugin registration
    if (options.workspacePath) {
      const agentsPath = path.join(options.workspacePath, 'AGENTS.md');
      const instructions = `## Agent Relay Integration (Codex CLI)
- Use \`agent-relay\` CLI or \`skills/agent-relay/scripts/dispatch.mjs --target=codex\` to orchestrate multi-epoch tasks across isolated Codex threads.
- **Hierarchical Planning Rule**: Strictly separate Macro Relay Epochs (2-4 major milestones requiring clean context reset & single-writer CAS lease transfer) from Micro Subagents (in-thread file reads, quick checks, and local tests). Never trigger a global Relay handoff for micro tasks.
- **Silent Materialization**: Spawn threads via \`codex.exe app-server --stdio\` (\`windowsHide: true\`) without opening extra console windows.
- **Native Control Tools**: \`relay_status\`, \`relay_pause\`, \`relay_resume\`, \`relay_stop\`, \`relay_chain\`, \`relay_materialize\`.
- Keep verbatim input intact and adhere to immutable task graph constraints.`;

      const { backupPath } = this.merger.mergeMarkdownBlock(agentsPath, instructions);

      const codexConfigPath = path.join(options.workspacePath, '.codex', 'config.json');
      this.merger.mergeJsonFile(codexConfigPath, (existing) => {
        const plugins = Array.isArray(existing.plugins) ? existing.plugins : [];
        const idx = plugins.findIndex((p: any) => p.id === 'agent-relay');
        const relayPlugin = {
          id: 'agent-relay',
          pluginId: 'agent-relay-codex',
          enabled: true,
          entry: entryPath,
          managedBy: 'agent-relay'
        };
        if (idx >= 0) {
          plugins[idx] = relayPlugin;
        } else {
          plugins.push(relayPlugin);
        }
        existing.plugins = plugins;
        return existing;
      });

      results.push({
        target: 'codex',
        scope: 'workspace',
        filePath: agentsPath,
        backupPath,
        status: 'installed'
      });
    }

    // 2. Global scope: ~/.codex/config.json & ~/.codex/plugins/agent-relay/plugin.json
    if (options.global) {
      const globalConfig = path.join(os.homedir(), '.codex', 'config.json');
      const { backupPath } = this.merger.mergeJsonFile(globalConfig, (existing) => {
        existing.agentRelay = {
          enabled: true,
          pluginId: 'agent-relay-codex',
          entry: entryPath,
          managedBy: 'agent-relay'
        };
        return existing;
      });

      const globalPlugin = path.join(os.homedir(), '.codex', 'plugins', 'agent-relay', 'plugin.json');
      this.merger.mergeJsonFile(globalPlugin, (existing) => {
        existing.name = 'agent-relay';
        existing.version = '0.1.0';
        existing.entry = entryPath;
        existing.pluginId = 'agent-relay-codex';
        existing.managedBy = 'agent-relay';
        return existing;
      });

      results.push({
        target: 'codex',
        scope: 'global',
        filePath: globalConfig,
        backupPath,
        status: 'installed'
      });
    }

    return results;
  }
}
