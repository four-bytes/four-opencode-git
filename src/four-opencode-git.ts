// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { Plugin as V1Plugin } from '@opencode-ai/plugin';
import { Plugin } from '@opencode/plugin';
import { toV2Registration } from './lib/v2-adapter';
import type { V2ToolEditor } from './lib/v2-adapter';
import { buildToolMap, legacyToolsEnabled } from './tool-registry';
import { setPluginClient, setPluginLogger } from './lib/plugin-log';
import { logDebugEvent } from './lib/debug-logger';
import { IssueSliceLayer } from './layers/issue-slice';

const PLUGIN_ID = 'four-opencode-git';

// ────────────────────────────────────────────────────────────────
// V2 (Promise plugin API)
// ────────────────────────────────────────────────────────────────

const v2Plugin = Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    // V2 has no `client.app.log` (`App` is only `{ name, version, channel }`)
    // and console output in plugin mode breaks the TUI. Diagnostics go to the
    // plugin's JSONL debug channel instead
    // (~/.cache/opencode/four-opencode-git/debug-YYYY-MM-DD.jsonl, CC_DEBUG=true).
    setPluginClient(undefined);
    setPluginLogger((level, message) => {
      logDebugEvent('plugin.warn', { level, message });
    });

    const directory = ctx.location.directory;
    const toolMap = buildToolMap(legacyToolsEnabled());

    await ctx.tool.transform((editor) => {
      const v2Editor = editor as unknown as V2ToolEditor;
      for (const [name, def] of Object.entries(toolMap)) {
        v2Editor.add(toV2Registration(name, def, directory));
      }
    });

    const issueSlice = new IssueSliceLayer();
    await ctx.session.hook('context', async (event) => {
      try {
        const content = await issueSlice.generate();
        if (content.content.trim()) {
          event.system.push({ type: 'text', text: content.content });
        }
      } catch {
        // non-blocking
      }
    });
  },
});

// ────────────────────────────────────────────────────────────────
// V1 (object entrypoint, OpenCode >= 1.18.29)
// ────────────────────────────────────────────────────────────────

const server: V1Plugin = async (ctx) => {
  // A prior V2 setup may have installed a console logger; V1 must stay console-free.
  setPluginLogger(undefined);
  setPluginClient(ctx?.client);
  const issueSlice = new IssueSliceLayer();

  return {
    'experimental.chat.system.transform': async (_input: unknown, output: { system: string[] }) => {
      try {
        const content = await issueSlice.generate();
        if (content.content.trim()) output.system.push(content.content);
      } catch {
        // non-blocking
      }
    },
    tool: buildToolMap(legacyToolsEnabled()),
  };
};

// One default export: V2 calls `setup`, V1 (>= 1.18.29) calls `server`.
const FourOpencodeGit = {
  ...v2Plugin,
  server,
};

export default FourOpencodeGit;
