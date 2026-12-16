import { describe, test, expect, afterEach, spyOn } from "bun:test";
import { tool } from "@opencode-ai/plugin";
import type { ToolDefinition } from "@opencode-ai/plugin";
import plugin from "../src/four-opencode-git";
import { toJsonSchema, toV2Registration, v1ToolContext } from "../src/lib/v2-adapter";
import { warnOnce } from "../src/lib/plugin-log";

function makeDef(execute: (input: Record<string, unknown>) => unknown): ToolDefinition {
  return {
    description: "test tool",
    args: {
      name: tool.schema.string().default("anon"),
    },
    execute,
  } as unknown as ToolDefinition;
}

const V2_CTX = {
  sessionID: "session-1",
  messageID: "message-1",
  agent: "developer",
  signal: new AbortController().signal,
};

type V2Tool = {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
};

async function setupV2() {
  const tools = new Map<string, V2Tool>();
  const hooks = new Map<string, (event: { system: unknown[] }) => Promise<void> | void>();

  const ctx = {
    location: {
      directory: process.cwd(),
      project: { id: "test", directory: process.cwd(), canonical: process.cwd() },
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({
          list: () => [],
          get: () => undefined,
          namespace: () => {},
          add: (definition: V2Tool) => tools.set(definition.name, definition),
          update: () => {},
          remove: () => {},
        });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async (name: string, callback: (event: { system: unknown[] }) => Promise<void> | void) => {
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
    },
  };

  await (plugin.setup as unknown as (c: unknown) => Promise<void>)(ctx);
  return { tools, hooks };
}

const ORIGINAL_LEGACY = process.env.FOUR_GIT_LEGACY_TOOLS;

afterEach(() => {
  if (ORIGINAL_LEGACY === undefined) delete process.env.FOUR_GIT_LEGACY_TOOLS;
  else process.env.FOUR_GIT_LEGACY_TOOLS = ORIGINAL_LEGACY;
});

describe("four-opencode-git", () => {
  test("exports both the V2 setup and the V1 server entrypoint", () => {
    expect(plugin.id).toBe("four-opencode-git");
    expect(typeof plugin.setup).toBe("function");
    expect(typeof plugin.server).toBe("function");
  });

  test("V2 registers the always-on tools with JSON-Schema inputs", async () => {
    delete process.env.FOUR_GIT_LEGACY_TOOLS;
    const { tools, hooks } = await setupV2();

    expect(tools.size).toBe(47);
    for (const name of [
      "git_diff",
      "git_status",
      "git_log_structured",
      "git_analyze",
      "issue_list",
      "forge_pr_merge",
      "forge_pr_threads",
      "forge_pr_resolve_thread",
      "forge_pr_reply_thread",
      "forge_label_apply",
      "gh_bot_review",
      "git_fetch",
      "git_pull",
      "git_branch",
      "git_worktree",
      "forge_branch_cleanup",
      "git_commit",
      "git_push",
      "git_post_merge_cleanup",
      "forgejo_repo_archive",
      "gitlab_mr_comment",
    ]) {
      expect(tools.has(name)).toBe(true);
    }
    // Legacy provider duplicates stay off by default.
    expect(tools.has("gh_issue_list")).toBe(false);
    expect(tools.has("gitlab_mr_create")).toBe(false);
    // `forge_branch_cleanup` covers all three forges, so `gh_branch_cleanup` is legacy-only (#124).
    expect(tools.has("gh_branch_cleanup")).toBe(false);
    // `forge_pr_close` covers GitHub + Forgejo, so the provider close tools are
    // legacy-only by design (moved in #78/#79).
    expect(tools.has("forge_pr_close")).toBe(true);
    expect(tools.has("gh_pr_close")).toBe(false);
    expect(tools.has("forgejo_pr_close")).toBe(false);
    // `forge_issue_edit` covers all three forges, so `gh_issue_edit` is legacy-only (#108).
    expect(tools.has("forge_issue_edit")).toBe(true);
    expect(tools.has("gh_issue_edit")).toBe(false);

    const diff = tools.get("git_diff")!;
    expect(diff.description.length).toBeGreaterThan(0);
    expect(diff.input.type).toBe("object");
    expect((diff.input.properties as Record<string, unknown>).staged).toBeDefined();

    // Enum survives the zod → JSON Schema conversion, and input io keeps
    // non-required fields out of `required`.
    const analyze = tools.get("git_analyze")!;
    const metric = (analyze.input.properties as Record<string, { enum?: string[] }>).metric;
    expect(metric.enum).toEqual([
      "curse_score",
      "bus_factor",
      "implicit_coupling",
      "ownership",
      "blast_radius",
      "trend",
      "pr_risk",
    ]);
    expect(analyze.input.required).toEqual(["metric"]);

    // The system-prompt hook is registered on the session domain.
    expect(hooks.has("context")).toBe(true);
  });

  test("V2 registers the legacy duplicates when FOUR_GIT_LEGACY_TOOLS=1", async () => {
    process.env.FOUR_GIT_LEGACY_TOOLS = "1";
    const { tools } = await setupV2();

    expect(tools.size).toBe(73);
    expect(tools.has("gh_issue_list")).toBe(true);
    expect(tools.has("gitlab_mr_create")).toBe(true);
    expect(tools.has("forgejo_pr_comments")).toBe(true);
    expect(tools.has("gh_pr_close")).toBe(true);
    expect(tools.has("forgejo_pr_close")).toBe(true);
  });

  test("V1 server still returns the hook and tool map", async () => {
    delete process.env.FOUR_GIT_LEGACY_TOOLS;
    const hooks = await (
      plugin.server as unknown as (input: unknown) => Promise<Record<string, unknown>>
    )({ client: undefined });

    expect(typeof hooks["experimental.chat.system.transform"]).toBe("function");
    const toolMap = hooks.tool as Record<string, unknown>;
    expect(Object.keys(toolMap)).toHaveLength(47);
    expect(toolMap.git_diff).toBeDefined();
    expect(toolMap.gh_issue_list).toBeUndefined();
  });

  test("every V2 tool input is an object schema with properties and no $schema", async () => {
    delete process.env.FOUR_GIT_LEGACY_TOOLS;
    const { tools } = await setupV2();
    expect(tools.size).toBeGreaterThan(0);
    for (const [name, def] of tools) {
      expect(def.input.type).toBe("object");
      expect(def.input.properties).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(def.input, "$schema")).toBe(false);
      expect(name.length).toBeGreaterThan(0);
    }

    process.env.FOUR_GIT_LEGACY_TOOLS = "1";
    const legacy = await setupV2();
    for (const def of legacy.tools.values()) {
      expect(def.input.type).toBe("object");
      expect(def.input.properties).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(def.input, "$schema")).toBe(false);
    }
  });

  test("V2 names equal the V1 buildToolMap names exactly (47 and 73)", async () => {
    delete process.env.FOUR_GIT_LEGACY_TOOLS;
    const { tools } = await setupV2();
    const v1 = await (
      plugin.server as unknown as (input: unknown) => Promise<Record<string, unknown>>
    )({ client: undefined });
    const v1Names = Object.keys(v1.tool as Record<string, unknown>).sort();
    expect([...tools.keys()].sort()).toEqual(v1Names);
    expect(v1Names).toHaveLength(47);

    process.env.FOUR_GIT_LEGACY_TOOLS = "1";
    const legacy = await setupV2();
    const v1Legacy = await (
      plugin.server as unknown as (input: unknown) => Promise<Record<string, unknown>>
    )({ client: undefined });
    const v1LegacyNames = Object.keys(v1Legacy.tool as Record<string, unknown>).sort();
    expect([...legacy.tools.keys()].sort()).toEqual(v1LegacyNames);
    expect(v1LegacyNames).toHaveLength(73);
  });

  test("toV2Registration applies zod defaults when input is omitted", async () => {
    const registration = toV2Registration(
      "defaulted",
      makeDef((input) => input.name),
      process.cwd(),
    );
    const result = await registration.execute({}, V2_CTX);
    expect(result).toEqual({ content: "anon" });
  });

  test("toV2Registration wraps a string result as content", async () => {
    const registration = toV2Registration(
      "stringy",
      makeDef(() => "plain text"),
      process.cwd(),
    );
    const result = await registration.execute({ name: "x" }, V2_CTX);
    expect(result).toEqual({ content: "plain text" });
  });

  test("toV2Registration preserves metadata from an { output, metadata } result", async () => {
    const registration = toV2Registration(
      "objecty",
      makeDef(() => ({ output: "structured output", metadata: { extra: true } })),
      process.cwd(),
    );
    const result = await registration.execute({ name: "x" }, V2_CTX);
    expect(result).toEqual({
      content: "structured output",
      metadata: { extra: true },
    });
  });

  test("toV2Registration maps V1 attachments to V2 file content blocks", async () => {
    const registration = toV2Registration(
      "attached",
      makeDef(() => ({
        title: "v1 title (not representable in V2)",
        output: "see attached",
        attachments: [{ type: "file" as const, mime: "image/png", url: "file:///tmp/a.png", filename: "a.png" }],
      })),
      process.cwd(),
    );
    const result = await registration.execute({ name: "x" }, V2_CTX);
    expect(result).toEqual({
      content: [
        { type: "text", text: "see attached" },
        { type: "file", uri: "file:///tmp/a.png", mime: "image/png", name: "a.png" },
      ],
    });
  });

  test("toV2Registration strips unknown/extra input keys via zod", async () => {
    const registration = toV2Registration(
      "strict",
      makeDef((input) => JSON.stringify(Object.keys(input).sort())),
      process.cwd(),
    );
    const result = await registration.execute({ name: "x", extra: "nope" }, V2_CTX);
    expect(result.content).toBe(JSON.stringify(["name"]));
  });

  test("v1ToolContext maps directory/session fields and exposes abort lazily", () => {
    const controller = new AbortController();
    const ctx = v1ToolContext("/repo/worktree", {
      sessionID: "s",
      messageID: "m",
      agent: "a",
      signal: controller.signal,
    });

    expect(ctx.directory).toBe("/repo/worktree");
    expect(ctx.worktree).toBe("/repo/worktree");
    expect(ctx.sessionID).toBe("s");
    expect(ctx.messageID).toBe("m");
    expect(ctx.agent).toBe("a");
    expect(ctx.abort).toBe(controller.signal);
  });

  test("toJsonSchema turns empty args into a bare empty-object schema", () => {
    const def = tool({
      description: "noargs",
      args: {},
      async execute() {
        return "";
      },
    });
    const schema = toJsonSchema(def);
    expect(schema).toEqual({ type: "object", properties: {} });
    expect(Object.keys(schema).sort()).toEqual(["properties", "type"]);
  });

  test("v1ToolContext only reads the abort signal when it is accessed", () => {
    let reads = 0;
    const ctx = {
      sessionID: "s",
      messageID: "m",
      agent: "a",
      get signal() {
        reads++;
        return new AbortController().signal;
      },
    };
    const compat = v1ToolContext("/p", ctx);
    expect(reads).toBe(0);
    void compat.abort;
    expect(reads).toBe(1);
    void compat.abort;
    expect(reads).toBe(2);
  });

  test("V2 plugin warnings never reach the console", async () => {
    const spies = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "info").mockImplementation(() => {}),
      spyOn(console, "warn").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
      spyOn(console, "debug").mockImplementation(() => {}),
    ];
    try {
      await setupV2();
      warnOnce(`v2-console-${Date.now()}-${Math.random()}`, "hello from V2");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("a prior V2 setup does not leave its logger for the V1 path", async () => {
    const logs: Array<{ level: string; message: string }> = [];
    const clientLog = (opts: { body: { level: string; message: string } }) => {
      logs.push({ level: opts.body.level, message: opts.body.message });
    };
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await setupV2();
      await (plugin.server as unknown as (input: unknown) => Promise<Record<string, unknown>>)({
        client: { app: { log: clientLog } },
      });
      warnOnce(`handoff-${Date.now()}-${Math.random()}`, "hello");
      expect(warnSpy).not.toHaveBeenCalled();
      expect(logs).toContainEqual({ level: "warn", message: "hello" });
    } finally {
      warnSpy.mockRestore();
    }
  });
});
