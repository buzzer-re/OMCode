#!/usr/bin/env bash
# Install OMCode into desktop VS Code and into every VS Code server / code-server on this machine.
#
#   ./install.sh                  build from source (fetches the pinned dev deps if needed), then install
#   ./install.sh --from dist      install the newest dist/omcode-*.vsix without building
#   ./install.sh --from FILE.vsix install that VSIX
#
# Targets (each is skipped when absent):
#   desktop      `code` on PATH (VS Code's CLI; never opens a window)
#   vscode-server ~/.vscode-server (Remote-SSH, tunnels, `code serve-web`); one install covers every server
#                version, they share ~/.vscode-server/extensions
#   code-server  `code-server` on PATH (coder/code-server)
set -euo pipefail

cd "$(dirname "$0")"

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

from=source
while [ $# -gt 0 ]; do
  case "$1" in
    --from) [ $# -ge 2 ] || usage 2; from=$2; shift 2 ;;
    --from=*) from=${1#--from=}; shift ;;
    -h|--help) usage 0 ;;
    *) echo "install.sh: unknown argument: $1" >&2; usage 2 ;;
  esac
done

case "$from" in
  source)
    command -v node >/dev/null || { echo "install.sh: node is required to build from source (or use --from dist)" >&2; exit 1; }
    [ -f node_modules/typescript/package.json ] || make deps
    make vsix
    vsix="dist/omcode-$(node -p "require('./package.json').version").vsix"
    ;;
  dist)
    vsix=$(ls -t dist/omcode-*.vsix 2>/dev/null | head -n 1 || true)
    [ -n "$vsix" ] || { echo "install.sh: no dist/omcode-*.vsix; run ./install.sh (builds it) or make vsix" >&2; exit 1; }
    ;;
  *.vsix)
    vsix=$from
    ;;
  *)
    echo "install.sh: --from takes source, dist or a .vsix file (got: $from)" >&2
    exit 2
    ;;
esac
[ -f "$vsix" ] || { echo "install.sh: $vsix not found" >&2; exit 1; }
vsix=$(cd "$(dirname "$vsix")" && pwd)/$(basename "$vsix")
echo "Installing $vsix"

installed=0
# The CLIs must never reach the desktop session: no display, so nothing can open a window.
install_with() {
  local label=$1 cli=$2
  if env -u WAYLAND_DISPLAY -u DISPLAY NODE_NO_WARNINGS=1 "$cli" --install-extension "$vsix" --force >/dev/null; then
    echo "  ✓ $label ($cli)"
    installed=$((installed + 1))
  else
    echo "  ✗ $label ($cli) failed" >&2
  fi
}

# 1. desktop VS Code (inside a remote terminal `code` is the server's remote CLI, which also works)
if command -v code >/dev/null; then
  install_with "VS Code" "$(command -v code)"
else
  echo "  - VS Code: no \`code\` on PATH, skipped"
fi

# 2. VS Code server: newest server binary; all versions share the extensions directory
server_root=${VSCODE_AGENT_FOLDER:-$HOME/.vscode-server}
server=$(ls -t "$server_root"/cli/servers/Stable-*/server/bin/code-server "$server_root"/bin/*/bin/code-server 2>/dev/null | head -n 1 || true)
if [ -n "$server" ] && [ -x "$server" ]; then
  install_with "VS Code server" "$server"
else
  echo "  - VS Code server: none under $server_root, skipped"
fi

# 3. coder/code-server
if command -v code-server >/dev/null; then
  install_with "code-server" "$(command -v code-server)"
else
  echo "  - code-server: not on PATH, skipped"
fi

[ "$installed" -gt 0 ] || { echo "install.sh: nothing was installed" >&2; exit 1; }
echo "Done: reload VS Code windows (Developer: Reload Window) to pick it up."
