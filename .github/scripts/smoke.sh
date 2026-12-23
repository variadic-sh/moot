#!/bin/sh
# Runs an installed openken the way a person and an agent would.
#   smoke.sh <openken> <version> [<the command its config must name>]
set -eu
p="$1"
fail() {
  echo "$1" >&2
  exit 1
}
[ "$("$p" --version)" = "openken $2" ] || fail "--version printed $("$p" --version)"
"$p" config | grep -qF "\"command\": \"${3:-$p}\"" || fail "config names another command: $("$p" config)"
"$p" papers --json | grep -q '^{"papers":' || fail "papers read nothing"
agent="$({
  echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'
  echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  echo '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"openken_papers","arguments":{}}}'
  sleep 5
} | "$p" mcp)"
case "$agent" in
  *"\"version\":\"$2\""*structuredContent*) echo "openken $2 works" ;;
  *) fail "the MCP server answered: $agent" ;;
esac
