#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# live-check-91.sh — offline smoke check for the dual V1/V2 default export.
#
# Strictly offline: it never starts opencode, never reads or writes
# ~/.config/opencode or ~/.personal-config and makes no network request.
#
# It builds the plugin and then imports the BUILT dist by absolute file URL to
# assert that V1 (server) and V2 (setup) expose the same tool set with valid
# object schemas, hooks on both runtimes, and no $schema dialect marker.
# ---------------------------------------------------------------------------
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ ! -d "$ROOT/node_modules" ]; then
  echo "ERROR: $ROOT/node_modules is missing." >&2
  echo "       This script is offline and will NOT run an install." >&2
  echo "       Run 'bun install' yourself first, then re-run this script." >&2
  exit 1
fi

echo "== Build =="
bun run build
echo

DIST="$ROOT/dist/four-opencode-git.js"
if [ ! -f "$DIST" ]; then
  echo "ERROR: expected build output missing: $DIST" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

CHECK_FILE="$TMP_DIR/check.mjs"
cat > "$CHECK_FILE" <<'BUN'
const { pathToFileURL } = await import("node:url");
const DIST = pathToFileURL(process.env.DIST).href;
const fail = (msg) => { console.error("FAIL: " + msg); process.exit(1); };
const assert = (cond, msg) => { if (!cond) fail(msg); };
const eq = (actual, expected, msg) =>
  assert(JSON.stringify(actual) === JSON.stringify(expected), msg + " (got " + JSON.stringify(actual) + ")");

const mod = await import(DIST);
const plugin = mod.default;

// ── Default export shape ────────────────────────────────────────────────
assert(plugin && typeof plugin === "object", "default export is an object");
assert(plugin.id === "four-opencode-git", "default export id === four-opencode-git");
assert(typeof plugin.setup === "function", "default export.setup is a function");
assert(typeof plugin.server === "function", "default export.server is a function");

// ── V1: server() returns the tool map + hook ────────────────────────────
const v1Hooks = await plugin.server({ client: {} });
assert(v1Hooks && typeof v1Hooks === "object", "V1 server() returns a hooks object");
assert(typeof v1Hooks["experimental.chat.system.transform"] === "function",
  "V1 hook registered: experimental.chat.system.transform");
assert(v1Hooks.tool && typeof v1Hooks.tool === "object", "V1 server() returns a tool map");
const v1Names = Object.keys(v1Hooks.tool).sort();
const defaultCount = v1Names.length;
assert(defaultCount === 31, "V1 default tool count === 31 (got " + defaultCount + ")");

// ── V2: setup() registers the same tools + context hook ─────────────────
function makeV2Ctx() {
  const tools = new Map();
  const hooks = new Map();
  return {
    tools,
    hooks,
    ctx: {
      location: { directory: process.cwd() },
      tool: {
        transform: async (callback) => {
          callback({ add: (definition) => tools.set(definition.name, definition) });
          return { dispose: async () => {} };
        },
      },
      session: {
        hook: async (name, callback) => {
          hooks.set(name, callback);
          return { dispose: async () => {} };
        },
      },
    },
  };
}

delete process.env.FOUR_GIT_LEGACY_TOOLS;
const v2Default = makeV2Ctx();
await plugin.setup(v2Default.ctx);
const v2DefaultNames = [...v2Default.tools.keys()].sort();
eq(v2DefaultNames, v1Names, "V2 default tool names equal V1 names exactly");
assert(v2Default.hooks.has("context"), "V2 hook registered: context");

for (const [name, def] of v2Default.tools) {
  assert(def.input && def.input.type === "object", "schema type object: " + name);
  assert(def.input.properties && typeof def.input.properties === "object",
    "schema has properties: " + name);
  assert(!Object.prototype.hasOwnProperty.call(def.input, "$schema"), "schema has no $schema: " + name);
}

// ── Legacy profile (FOUR_GIT_LEGACY_TOOLS=1) ────────────────────────────
process.env.FOUR_GIT_LEGACY_TOOLS = "1";
const v1LegacyHooks = await plugin.server({ client: {} });
const v1LegacyNames = Object.keys(v1LegacyHooks.tool).sort();
const legacyCount = v1LegacyNames.length;
assert(legacyCount === 55, "V1 legacy tool count === 55 (got " + legacyCount + ")");

const v2Legacy = makeV2Ctx();
await plugin.setup(v2Legacy.ctx);
eq([...v2Legacy.tools.keys()].sort(), v1LegacyNames, "V2 legacy tool names equal V1 legacy names exactly");

for (const [name, def] of v2Legacy.tools) {
  assert(def.input && def.input.type === "object", "legacy schema type object: " + name);
  assert(def.input.properties && typeof def.input.properties === "object",
    "legacy schema has properties: " + name);
  assert(!Object.prototype.hasOwnProperty.call(def.input, "$schema"), "legacy schema has no $schema: " + name);
}
delete process.env.FOUR_GIT_LEGACY_TOOLS;

console.log("V1 tools (default): " + defaultCount);
console.log("V2 tools (default): " + v2DefaultNames.length);
console.log("V1/V2 legacy tools: " + legacyCount);
console.log("OK: V1 + V2 entrypoints behave");
BUN

echo "== Contract check (built dist) =="
DIST="$DIST" bun "$CHECK_FILE"

echo
echo "What to look for on OpenCode V1 (manual):"
cat <<'CHECKLIST'
  [ ] exactly 31 tool names are listed, identical to the V1 server tool map
  [ ] no console/log noise from the plugin in the terminal UI
  [ ] the TUI renders cleanly (no garbled output after plugin load)
CHECKLIST
