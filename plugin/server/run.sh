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
# then `node` on PATH, and it has to be 24+. It never scans version managers or downloads anything: the
# client is waiting for the MCP handshake. stdout belongs to MCP, so errors go to stderr. Problems
# with the install are reported here, at connect, not in the middle of a task.
#
# Plain sh, because dash idles at a third of bash's memory.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
install="$(cd "$here/../.." && pwd)/scripts/install.sh"
fail() { echo "superuse: $1" >&2; exit 1; }

# Set $node, and $problem to what keeps the server from starting, or to nothing.
check_install() {
  problem=
  node="${SUPERUSE_NODE:-}"
  [ -n "$node" ] || node="$(cat "$HOME/.config/superuse/node-path" 2>/dev/null || true)"
  [ -n "$node" ] || node="$(command -v node || true)"
  "$node" -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' </dev/null >/dev/null 2>&1 ||
    problem="no working Node 24+ at ${node:-any place on PATH}; run $install to pick one"
  # npm deletes this file first and writes it last, so it is only there when the install is complete.
  [ -f "$here/node_modules/.package-lock.json" ] || problem="server dependencies are missing; run $install"
}
check_install
[ -z "$problem" ] || fail "$problem"

# What to answer: two lines that handshake.ts writes, and the plugin's version.
{ IFS= read -r server_fields && IFS= read -r tools; } <"$here/handshake.txt" ||
  fail "$here/handshake.txt is incomplete; restore this checkout with git, then run $install"
version=
while IFS= read -r line; do
  case $line in *'"version": "'*) version=${line#*'"version": "'}; version=${version%%\"*}; break ;; esac
done <"$here/../.claude-plugin/plugin.json"

# Become the server and give it $line to answer. `read` takes one byte at a time from a pipe, so
# whatever the client sent after $line is still there for the server to read. The two messages go
# through a pipe on descriptor 3, where other users can't see them as they could arguments.
#
# Returns only when the server can't start. The install can change while a session waits: an update
# empties node_modules for a moment. Clients don't restart a server that exits, so this one stays.
start_server() {
  check_install
  [ -z "$problem" ] || return 0
  exec "$node" "$here/main.ts" --handoff 3<<MESSAGES
$initialize
$line
MESSAGES
}

# If the client's environment has these, the shell would pass their new values, whole messages, on to
# the server, and one variable can hold only 128 KB there.
unset line call initialize
initialize= # the client's initialize message, once answered

while IFS= read -r line || [ -n "$line" ]; do # the last line may have no newline
  # Split the message into its id and `call`, which starts at "method". Both stay empty if it has
  # another shape.
  id= call=
  case $line in
    '{"method":"notifications/'* | '{"jsonrpc":"2.0","method":"notifications/'*) continue ;; # the server ignores them too
    '{"jsonrpc":"2.0","id":'*'}') call=${line#'{"jsonrpc":"2.0","id":'}; id=${call%%,*}; call=${call#*,} ;;
    '{"method":"'*',"jsonrpc":"2.0","id":'*'}') call=${line#'{'}; id=${line##*',"jsonrpc":"2.0","id":'}; id=${id%'}'} ;;
  esac
  # An id is a number or a plain string.
  bare=${id#'"'}
  [ "$bare" = "$id" ] || bare=${bare%'"'}
  case $bare in '' | *[!A-Za-z0-9._-]*) id= call= ;; esac

  case $call in
    '"method":"initialize","params":{"protocolVersion":"'[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'"'*)
      protocol=${call#'"method":"initialize","params":{"protocolVersion":"'}; protocol=${protocol%%\"*}
      initialize=$line
      answer='"result":{"protocolVersion":"'$protocol'","serverInfo":{"name":"superuse","version":"'$version'"},'$server_fields ;;
    '"method":"tools/list"'*) answer='"result":'$tools ;;
    '"method":"ping"'*) answer='"result":{}' ;;
    '"method":"server/discover"'*) answer='"error":{"code":-32601,"message":"unknown method server/discover"}' ;; # a newer protocol's first message
    *)
      start_server
      [ -n "$id" ] || fail "$problem"
      answer='"error":{"code":-32603,"message":"superuse: '$(printf %s "$problem" | sed 's/[\\"]/\\&/g')', then try again"}' ;;
  esac
  printf '{"jsonrpc":"2.0","id":%s,%s}\n' "$id" "$answer"
done
