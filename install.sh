#!/usr/bin/env bash
# Install OMCode and the omc it runs, in one go:
#
#   curl -fsSL https://raw.githubusercontent.com/buzzer-re/OMCode/main/install.sh | bash
#
# omc: the one already installed is used when it is new enough. Otherwise the release pinned below is downloaded,
# checked against its sha256 here and installed as ~/.local/bin/omc.
# OMCode: the latest release's VSIX, checked against the release's SHA256SUMS, goes into every VS Code on this machine:
#   VS Code         `code` on PATH, or the app in /Applications on macOS (never opens a window)
#   VS Code server  ~/.vscode-server (Remote-SSH, tunnels, `code serve-web`); all server versions share its extensions
#   code-server     `code-server` on PATH (coder/code-server)
#
# From a clone, ./install.sh builds from source instead. See --help for the other sources.
# Works with the bash 3.2 macOS ships. Everything runs inside main(), so a download cut off halfway executes nothing.
set -euo pipefail

REPO=buzzer-re/OMCode

# The omc release OMCode is tested against (scripts/ci.sh runs the e2e suite on this very binary), and the oldest one
# it accepts. To move it: the version, the three hashes from the release's SHA256SUMS, MIN_OMC_VERSION in
# src/omc/launcher.ts and the mock model's hash in scripts/ci.sh.
OMC_VERSION=19.9.0
OMC_SHA256_linux_x86_64=194fe4b742fabe26073b1715f7c9cb090319054acc9d4edc0ea4beaeb8bb8ac6
OMC_SHA256_linux_arm64=4bd5167e8a4aa78336887f546c0f8d3596a5e645f44fd4ad7f455db9f29fa918
OMC_SHA256_macos_arm64=2ad018d1c252a49bef789701d3b248520ad4181e2d515373e05e0ce53c63035b

usage() {
  cat <<'EOF'
Install OMCode into VS Code, the VS Code server and code-server, whichever exist, and omc if it is missing or too old.

  curl -fsSL https://raw.githubusercontent.com/buzzer-re/OMCode/main/install.sh | bash
  ./install.sh                   from a clone: build from source, then install
  ./install.sh --from release    the latest release (add --version v0.5.0 for another one)
  ./install.sh --from dist       the newest dist/omcode-*.vsix, as is
  ./install.sh --from FILE.vsix  that file
  ./install.sh --omc-only        only omc

OMC_INSTALL_DIR  where omc is looked for and installed (default: PATH, then ~/.local/bin)
EOF
  exit "${1:-0}"
}

say() { printf '%s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }

sha256_of() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'
}

# check FILE SHA256
check() {
  local got
  got=$(sha256_of "$1")
  [ "$got" = "$2" ] || die "checksum mismatch for $(basename "$1") (expected $2, got $got); nothing was installed from it"
}

download() { curl -fsSL --proto '=https' --tlsv1.2 -o "$2" "$1"; }

# ---- omc ------------------------------------------------------------------------------------------------------

# "19.9.0" for an omc binary, nothing when it does not run
version_of() { "$1" --version 2>/dev/null </dev/null | sed -n 's|^omc/\([0-9][0-9.]*\).*|\1|p' | head -n 1; }

# at_least HAVE WANT
at_least() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit !(x[i] + 0 > y[i] + 0)
    exit 0
  }'
}

install_omc() {
  local dir=${OMC_INSTALL_DIR:-$HOME/.local/bin} found="" have p os arch want name
  if [ -z "${OMC_INSTALL_DIR:-}" ]; then found=$(command -v omc || true); fi
  [ "$found" != "$dir/omc" ] || found=""
  for p in "$found" "$dir/omc"; do
    [ -n "$p" ] && [ -x "$p" ] || continue
    have=$(version_of "$p")
    if [ -n "$have" ] && at_least "$have" "$OMC_VERSION"; then
      say "omc $have: using $p"
      shadowed "$found" "$p"
      return 0
    fi
    say "omc ${have:-that does not run}: $p, OMCode needs $OMC_VERSION or newer"
  done

  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=macos ;;
    *) os=$(uname -s) ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch=x86_64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) arch=$(uname -m) ;;
  esac
  # a shell running under Rosetta reports x86_64 on Apple silicon
  if [ "$os-$arch" = macos-x86_64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
  case "$os-$arch" in
    linux-x86_64) want=$OMC_SHA256_linux_x86_64 ;;
    linux-arm64) want=$OMC_SHA256_linux_arm64 ;;
    macos-arm64) want=$OMC_SHA256_macos_arm64 ;;
    *)
      omc_missing="omc has no prebuilt binary for $os-$arch. See https://github.com/buzzer-re/Oh-My-C#installing"
      return 0
      ;;
  esac

  name=omc-$OMC_VERSION-$os-$arch
  say "omc $OMC_VERSION: downloading $name.tar.gz"
  download "https://github.com/buzzer-re/Oh-My-C/releases/download/v$OMC_VERSION/$name.tar.gz" "$tmp/$name.tar.gz" ||
    die "could not download omc $OMC_VERSION"
  check "$tmp/$name.tar.gz" "$want"
  tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
  [ "$(version_of "$tmp/$name/omc")" = "$OMC_VERSION" ] ||
    die "omc $OMC_VERSION does not run on this system (on Linux it needs glibc 2.35+ and OpenSSL 3)"
  mkdir -p "$dir"
  # next to the old binary, then renamed over it, so a running omc keeps working
  cp "$tmp/$name/omc" "$dir/.omc.new.$$"
  chmod 755 "$dir/.omc.new.$$"
  mv -f "$dir/.omc.new.$$" "$dir/omc"
  say "omc $OMC_VERSION: installed $dir/omc"
  shadowed "$found" "$dir/omc"
}

# OMCode runs the first omc on PATH: say so when that one is still too old
shadowed() {
  local have
  [ -n "$1" ] && [ "$1" != "$2" ] || return 0
  have=$(version_of "$1")
  if [ -n "$have" ] && at_least "$have" "$OMC_VERSION"; then return 0; fi
  omc_missing="$1 comes first on PATH and is too old for OMCode. Remove or update it, or set \"omcode.omcPath\": \"$2\" in VS Code."
}

# ---- OMCode ---------------------------------------------------------------------------------------------------

# release_asset NAME: into $tmp. While the repository is private only an authenticated gh can read it.
release_asset() {
  local base=https://github.com/$REPO/releases/latest/download
  [ "$version" = latest ] || base=https://github.com/$REPO/releases/download/$version
  download "$base/$1" "$tmp/$1" 2>/dev/null && return 0
  command -v gh >/dev/null || return 1
  if [ "$version" = latest ]; then
    gh release download -R "$REPO" -p "$1" -D "$tmp" --clobber 2>/dev/null </dev/null
  else
    gh release download "$version" -R "$REPO" -p "$1" -D "$tmp" --clobber 2>/dev/null </dev/null
  fi
}

# sets $vsix
get_vsix() {
  case "$from" in
    source)
      command -v node >/dev/null || die "node 22+ is required to build from source (or use --from release)"
      [ -f "$here/node_modules/typescript/package.json" ] || make -C "$here" deps
      make -C "$here" vsix
      vsix="$here/dist/omcode-$(cd "$here" && node -p "require('./package.json').version").vsix"
      ;;
    dist)
      vsix=$(ls -t "$here"/dist/omcode-*.vsix 2>/dev/null | head -n 1 || true)
      [ -n "$vsix" ] || die "no dist/omcode-*.vsix; run ./install.sh (builds it) or make vsix"
      ;;
    release)
      local name
      release_asset SHA256SUMS || die "no $version release of $REPO to download"
      name=$(awk '$2 ~ /^omcode-[0-9A-Za-z.-]*\.vsix$/ { print $2; exit }' "$tmp/SHA256SUMS")
      [ -n "$name" ] || die "the release's SHA256SUMS lists no omcode-*.vsix"
      say "OMCode: downloading $name"
      release_asset "$name" || die "could not download $name"
      check "$tmp/$name" "$(awk -v f="$name" '$2 == f { print $1 }' "$tmp/SHA256SUMS")"
      vsix=$tmp/$name
      ;;
    *.vsix)
      [ -f "$from" ] || die "$from not found"
      vsix=$(cd "$(dirname "$from")" && pwd)/$(basename "$from")
      ;;
  esac
}

# install_into LABEL CLI. The CLIs must never reach the desktop session: no display, so nothing can open a window.
install_into() {
  if env -u WAYLAND_DISPLAY -u DISPLAY NODE_NO_WARNINGS=1 "$2" --install-extension "$vsix" --force >/dev/null </dev/null; then
    say "  ✓ $1 ($2)"
    installed=$((installed + 1))
  else
    say "  ✗ $1 ($2) failed" >&2
    failed=1
  fi
}

# VS Code's CLI: on PATH, or inside the app (macOS leaves it off PATH until "Install 'code' command in PATH" is run)
vscode_cli() {
  local p
  if command -v code; then return 0; fi
  for p in "/Applications" "$HOME/Applications"; do
    p="$p/Visual Studio Code.app/Contents/Resources/app/bin/code"
    if [ -x "$p" ]; then printf '%s\n' "$p"; return 0; fi
  done
}

install_omcode() {
  local cli server_root=${VSCODE_AGENT_FOLDER:-$HOME/.vscode-server}
  say "OMCode: installing $(basename "$vsix")"
  cli=$(vscode_cli)
  if [ -n "$cli" ]; then install_into "VS Code" "$cli"; else say "  - VS Code: not found, skipped"; fi
  cli=$(ls -t "$server_root"/cli/servers/Stable-*/server/bin/code-server "$server_root"/bin/*/bin/code-server 2>/dev/null | head -n 1 || true)
  if [ -n "$cli" ] && [ -x "$cli" ]; then install_into "VS Code server" "$cli"; fi
  cli=$(command -v code-server || true)
  if [ -n "$cli" ]; then install_into "code-server" "$cli"; fi
  [ "$installed" -gt 0 ] || die "OMCode was not installed anywhere"
}

main() {
  here="" from="" version=latest omc_only=0 omc_missing="" vsix="" installed=0 failed=0
  # a clone has the sources next to this script; piped into bash there is no script file at all
  if [ -f "${BASH_SOURCE[0]:-}" ]; then
    here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
    [ -f "$here/package.json" ] && [ -d "$here/src" ] || here=""
  fi
  while [ $# -gt 0 ]; do
    case "$1" in
      --from) [ $# -ge 2 ] || usage 2; from=$2; shift 2 ;;
      --from=*) from=${1#--from=}; shift ;;
      --version) [ $# -ge 2 ] || usage 2; version=v${2#v}; shift 2 ;;
      --version=*) version=${1#--version=}; version=v${version#v}; shift ;;
      --omc-only) omc_only=1; shift ;;
      -h|--help) usage 0 ;;
      *) echo "install.sh: unknown argument: $1" >&2; usage 2 >&2 ;;
    esac
  done
  # --version names a release
  if [ -z "$from" ]; then
    if [ -n "$here" ] && [ "$version" = latest ]; then from=source; else from=release; fi
  fi
  case "$from" in
    source|dist) [ -n "$here" ] || die "--from $from needs a clone of $REPO" ;;
    release|*.vsix) ;;
    *) die "--from takes source, release, dist or a .vsix file (got: $from)" ;;
  esac
  command -v curl >/dev/null || die "curl is required"

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  if [ "$omc_only" = 0 ]; then get_vsix; fi
  install_omc
  if [ "$omc_only" = 0 ]; then install_omcode; fi
  if [ -n "$omc_missing" ]; then
    say "install.sh: $omc_missing" >&2
    exit 1
  fi
  [ "$failed" = 0 ] || exit 1
  [ "$omc_only" = 1 ] || say "Done. Reload open VS Code windows (Developer: Reload Window) and click {o} in the editor toolbar."
}

main "$@"
