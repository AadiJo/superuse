#!/bin/sh
# MCP launcher for the superuse server. Claude's plugin manifest and Codex's registration both run
# this file, so a client started from a GUI (without the shell's PATH) still finds Node.
#
# Every agent thread starts one of these, and few ever use the desktop. So the shell answers the
# handshake itself and waits, at under 0.2 MB where Node takes 45. On the first message it doesn't
# know, normally the first tool call, it execs the Node server (main.ts), which keeps this process's
# pid, environment and pipes. One session is still one process, with its own sandbox, approvals and
# driver, and it ends when its client does.
#
# It only recognizes messages by the exact key order Claude Code and Codex write. Anything else goes
# to the server, which parses JSON properly: a mismatch costs memory, never a wrong answer.
# bench/sessions-check.ts holds both clients' messages and compares the answers with main.ts's.
#
# Node, in order: $SUPERUSE_NODE, the path scripts/install.sh recorded in ~/.config/superuse/node-path,
# then `node` on PATH if it's 24+. It never scans version managers or downloads anything: the
# client is waiting for the MCP handshake. stdout belongs to MCP, so errors go to stderr. Problems
# with the install are reported here, at connect, not in the middle of a task.
#
# Plain sh, because dash idles at a third of bash's memory.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
install="$(cd "$here/../.." && pwd)/scripts/install.sh"
fail() { echo "superuse: $1" >&2; exit 1; }

node="${SUPERUSE_NODE:-}"
[ -n "$node" ] || node="$(cat "$HOME/.config/superuse/node-path" 2>/dev/null || true)"
if [ -n "$node" ]; then
  [ -x "$node" ] || fail "no Node at $node; run $install to pick a Node 24+"
else
  node="$(command -v node || true)"
  if [ -z "$node" ] || ! "$node" -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)'; then
    fail "no Node 24+ recorded or on PATH; run $install to pick a Node 24+"
  fi
fi
[ -d "$here/node_modules/quickjs-emscripten" ] || fail "server dependencies are missing; run $install"

# What to answer: two lines that handshake.ts writes, and the plugin's version.
{ IFS= read -r server_fields && IFS= read -r tools; } <"$here/handshake.txt"
version=
while IFS= read -r line; do
  case $line in *'"version": "'*) version=${line#*'"version": "'}; version=${version%%\"*}; break ;; esac
done <"$here/../.claude-plugin/plugin.json"

initialize= # the client's initialize message, once answered

# Become the server and give it $line to answer. `read` takes one byte at a time from a pipe, so
# whatever the client sent after $line is still there for the server to read. The two messages go
# through a pipe on descriptor 3, where other users can't see them as they could arguments.
start_server() {
  exec "$node" "$here/main.ts" --handoff 3<<MESSAGES
$initialize
$line
MESSAGES
}

while IFS= read -r line; do
  # Split the message into its id and `call`, which starts at "method".
  case $line in
    '{"method":"notifications/'* | '{"jsonrpc":"2.0","method":"notifications/'*) continue ;; # the server ignores them too
    '{"method":"tools/call"'*) start_server ;;
    '{"jsonrpc":"2.0","id":'*) call=${line#'{"jsonrpc":"2.0","id":'}; id=${call%%,*}; call=${call#*,} ;;
    '{"method":"'*',"jsonrpc":"2.0","id":'*'}') call=${line#'{'}; id=${line##*',"jsonrpc":"2.0","id":'}; id=${id%'}'} ;;
    *) start_server ;;
  esac
  # An id is a number or a plain string.
  bare=${id#'"'}
  [ "$bare" = "$id" ] || bare=${bare%'"'}
  case $bare in '' | *[!A-Za-z0-9._-]*) start_server ;; esac

  case $call in
    '"method":"initialize"'*'"protocolVersion":"'*)
      protocol=${call#*'"protocolVersion":"'}; protocol=${protocol%%\"*}
      case $protocol in *[!0-9-]*) start_server ;; esac
      initialize=$line
      answer='"result":{"protocolVersion":"'$protocol'","serverInfo":{"name":"superuse","version":"'$version'"},'$server_fields ;;
    '"method":"tools/list"'*) answer='"result":'$tools ;;
    '"method":"ping"'*) answer='"result":{}' ;;
    '"method":"server/discover"'*) answer='"error":{"code":-32601,"message":"unknown method server/discover"}' ;; # a newer protocol's first message
    *) start_server ;;
  esac
  printf '{"jsonrpc":"2.0","id":%s,%s}\n' "$id" "$answer"
done
