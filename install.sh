#!/usr/bin/env bash
# Install OMCode into desktop VS Code and into every VS Code server / code-server on this machine.
#
#   curl -fsSL https://raw.githubusercontent.com/buzzer-re/OMCode/main/install.sh | bash
#                                 the latest release, checked against its SHA256SUMS
#   ./install.sh                  from a clone: build from source (fetches the pinned dev deps if needed), then install
#   ./install.sh --from release   the latest release (--version v0.5.0 for another one)
#   ./install.sh --from dist      install the newest dist/omcode-*.vsix without building
#   ./install.sh --from FILE.vsix install that VSIX
#
# Targets (each is skipped when absent):
#   desktop      `code` on PATH (VS Code's CLI; never opens a window)
#   vscode-server ~/.vscode-server (Remote-SSH, tunnels, `code serve-web`); one install covers every server
#                version, they share ~/.vscode-server/extensions
#   code-server  `code-server` on PATH (coder/code-server)
set -euo pipefail

REPO=buzzer-re/OMCode

usage() {
  cat <<'EOF'
Install OMCode into desktop VS Code, the VS Code server and code-server, whichever exist.

  curl -fsSL https://raw.githubusercontent.com/buzzer-re/OMCode/main/install.sh | bash
  ./install.sh                  from a clone: build from source, then install
  ./install.sh --from release   the latest release (add --version v0.5.0 for another one)
  ./install.sh --from dist      the newest dist/omcode-*.vsix, as is
  ./install.sh --from FILE.vsix that file
EOF
  exit "${1:-0}"
}

# A clone has the sources next to this script; piped into bash there is no script file at all.
here=
if [ -f "${BASH_SOURCE[0]:-}" ]; then
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  [ -f "$here/package.json" ] && [ -d "$here/src" ] || here=
fi

from=${here:+source}
from=${from:-release}
version=latest
while [ $# -gt 0 ]; do
  case "$1" in
    --from) [ $# -ge 2 ] || usage 2; from=$2; shift 2 ;;
    --from=*) from=${1#--from=}; shift ;;
    --version) [ $# -ge 2 ] || usage 2; version=$2; shift 2 ;;
    --version=*) version=${1#--version=}; shift ;;
    -h|--help) usage 0 ;;
    *) echo "install.sh: unknown argument: $1" >&2; usage 2 ;;
  esac
done

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

case "$from" in
  source|dist)
    [ -n "$here" ] || { echo "install.sh: --from $from needs a clone of $REPO" >&2; exit 2; }
    cd "$here"
    ;;
esac

case "$from" in
  source)
    command -v node >/dev/null || { echo "install.sh: node 22+ is required to build from source (or use --from release)" >&2; exit 1; }
    [ -f node_modules/typescript/package.json ] || make deps
    make vsix
    vsix="dist/omcode-$(node -p "require('./package.json').version").vsix"
    ;;
  dist)
    vsix=$(ls -t dist/omcode-*.vsix 2>/dev/null | head -n 1 || true)
    [ -n "$vsix" ] || { echo "install.sh: no dist/omcode-*.vsix; run ./install.sh (builds it) or make vsix" >&2; exit 1; }
    ;;
  release)
    command -v curl >/dev/null || { echo "install.sh: curl is required" >&2; exit 1; }
    if [ "$version" = latest ]; then
      base="https://github.com/$REPO/releases/latest/download"
    else
      base="https://github.com/$REPO/releases/download/v${version#v}"
    fi
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" ||
      { echo "install.sh: no release at $base" >&2; exit 1; }
    name=$(awk '$2 ~ /^omcode-.*\.vsix$/ { print $2; exit }' "$tmp/SHA256SUMS")
    [ -n "$name" ] || { echo "install.sh: the release's SHA256SUMS lists no omcode-*.vsix" >&2; exit 1; }
    echo "Downloading $name"
    curl -fsSL -o "$tmp/$name" "$base/$name"
    (cd "$tmp" && grep " $name\$" SHA256SUMS | sha256 -c - >/dev/null) ||
      { echo "install.sh: $name does not match the release's SHA256SUMS" >&2; exit 1; }
    vsix=$tmp/$name
    ;;
  *.vsix)
    vsix=$from
    ;;
  *)
    echo "install.sh: --from takes source, release, dist or a .vsix file (got: $from)" >&2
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

if ! command -v omc >/dev/null && [ ! -x "$HOME/.local/bin/omc" ]; then
  echo
  echo "OMCode runs omc, which is not installed yet. To install it:"
  echo "  curl -fsSL https://raw.githubusercontent.com/buzzer-re/Oh-My-C/main/install.sh | sh"
fi
