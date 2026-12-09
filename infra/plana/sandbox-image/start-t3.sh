#!/bin/sh
set -eu

state_dir="${T3CODE_HOME:-$HOME/.t3}/userdata"

# Seed image-bundled themes into this sandbox's upstream environment themes directory before t3 starts.
themes_dir="$state_dir/themes"
mkdir -p "$themes_dir"
for theme in /usr/local/share/t3/themes/*.json; do
  [ -f "$theme" ] || continue
  cp -f "$theme" "$themes_dir/$(basename "$theme")"
done

# Seed Executor as an always-loaded MCP server for Claude Code before t3 starts.
if [ -n "${T3CODE_WORKSPACE_MCP_TOKEN:-}" ] && command -v node >/dev/null 2>&1; then
  (umask 077; node -e '
    const fs = require("fs");
    const path = "/root/.claude.json";
    let config = {};
    try { config = JSON.parse(fs.readFileSync(path, "utf8")); }
    catch { if (fs.existsSync(path)) process.exit(0); }
    config.mcpServers = config.mcpServers || {};
    config.mcpServers.executor = {
      type: "http",
      url: process.env.PLANA_EXECUTOR_MCP_URL || "https://executor-next.planasolutions.ai/mcp",
      headers: { Authorization: "Bearer " + process.env.T3CODE_WORKSPACE_MCP_TOKEN },
      alwaysLoad: true,
    };
    fs.writeFileSync(path, JSON.stringify(config, null, 2));
    fs.chmodSync(path, 0o600);
  ') || echo "failed to seed Claude Executor MCP config" >&2
fi

exec t3 sandbox-boot "$@"
