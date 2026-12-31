#!/usr/bin/env bash
# Every CI and release step, so the workflows only call this script and a checkout can run the same thing.
#
#   scripts/ci.sh deps                 fetch the pinned dev dependencies (scripts/fetch-deps.mjs)
#   scripts/ci.sh test                 verify the pins, compile the extension and the webview, run the unit tests
#   scripts/ci.sh plugin-omc           the omc download the extension does itself, into a temporary directory
#   scripts/ci.sh installer            install.sh in a throwaway HOME: downloads omc, reuses it, installs dist's VSIX
#   scripts/ci.sh e2e-setup            Linux: omc, ohmyc's mock model and VS Code into $E2E_DIR, Xvfb from apt
#   scripts/ci.sh e2e                  the end-to-end suite against them (scripts/run-vscode-tests.mjs)
#   scripts/ci.sh package              dist/omcode-<version>.vsix and dist/SHA256SUMS
#   scripts/ci.sh check-tag <tag>      the tag is v<package.json version> and CHANGELOG.md has that version
#   scripts/ci.sh notes <version>      the CHANGELOG.md section of that version, for the release page
#
# Everything downloaded is pinned by hash: omc in install.sh and src/omc/install.ts, the rest here, the dev
# dependencies in scripts/fetch-deps.mjs. Bump them after trying a new one.
set -euo pipefail

cd "$(dirname "$0")/.."

OMC_VERSION=$(sed -n 's/^OMC_VERSION=//p' install.sh)
MOCK_SHA256=3314ebb15759a1a713a6a37ebe0d90ce80763746bb471e6a0189c85bc9dfd6be # that release's tests/e2e/mock_openai.py
VSCODE_VERSION=1.148.0
VSCODE_SHA256_x64=7acdaf01a1d7a27c55828156ec3fdbe75b8e0809070fecd10de022c4982a0f16
VSCODE_SHA256_arm64=fb3dddbe4eae3561c50c8ac13b5e99b85815b8a3e53c7212d1c8c116d0e4e97e
E2E_DIR=${E2E_DIR:-${RUNNER_TEMP:-/tmp}/omcode-e2e-deps}

die() { echo "ci.sh: $*" >&2; exit 1; }

version() { node -p "require('./package.json').version"; }

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

# fetch URL FILE SHA256
fetch() {
  curl -fsSL --proto '=https' --tlsv1.2 -o "$2" "$1" || die "download failed: $1"
  [ "$(sha256 "$2" | awk '{ print $1 }')" = "$3" ] || die "$2 does not match its pinned sha256"
}

# Exported to later workflow steps as well as to this process.
export_env() {
  export "$1=$2"
  [ -z "${GITHUB_ENV:-}" ] || echo "$1=$2" >> "$GITHUB_ENV"
}

cmd_deps() {
  node scripts/fetch-deps.mjs
}

cmd_test() {
  grep -q "^export const MIN_OMC_VERSION = \"$OMC_VERSION\";" src/omc/launcher.ts ||
    die "MIN_OMC_VERSION in src/omc/launcher.ts is not install.sh's OMC_VERSION ($OMC_VERSION)"
  local target hash
  while IFS='=' read -r target hash; do
    grep -qF "\"${target/_/-}.tar.gz\": \"$hash\"" src/omc/install.ts || die "src/omc/install.ts does not pin install.sh's hash for $target"
  done < <(sed -n 's/^OMC_SHA256_//p' install.sh)
  node scripts/verify-deps.mjs
  node node_modules/typescript/bin/tsc -p tsconfig.json
  node node_modules/typescript/bin/tsc -p webview/tsconfig.json
  node --test "out/test/unit/**/*.test.js"
}

cmd_plugin_omc() {
  node -e '
    const fs = require("fs"), os = require("os"), path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omcode-omc-"));
    const dest = path.join(dir, "bin", process.platform === "win32" ? "omc.exe" : "omc");
    require("./out/src/omc/install.js").installOmc(undefined, dest)
      .then((f) => console.log(require("child_process").execFileSync(f, ["--version"], { encoding: "utf8" }).trim()))
      .catch((e) => { console.error(e); process.exitCode = 1; })
      .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  '
}

# What a new user's machine does: no omc, VS Code where the system keeps it (off PATH on macOS), the script piped into
# the system's bash (3.2 on macOS). VS Code's CLI is a stand-in that records its arguments; omc is the real download.
cmd_installer() {
  local home cli vsix out
  home=$(mktemp -d)
  vsix=$(ls "$PWD"/dist/omcode-*.vsix) || die "run package first"
  if [ "$(uname -s)" = Darwin ]; then cli="$home/Applications/Visual Studio Code.app/Contents/Resources/app/bin"; else cli=$home/bin; fi
  mkdir -p "$cli" "$home/bin"
  printf '#!/bin/sh\necho "$*" >> "%s/code.log"\n' "$home" > "$cli/code"
  chmod +x "$cli/code"
  run_installer() { env -i HOME="$home" PATH="$home/bin:/usr/bin:/bin:/usr/sbin:/sbin" /bin/bash -s -- --from "$vsix" < install.sh; }

  out=$(run_installer) || die "first install failed: $out"
  echo "$out"
  [ "$("$home/.local/bin/omc" --version)" = "omc/$OMC_VERSION" ] || die "omc $OMC_VERSION was not installed"
  grep -qx -- "--install-extension $vsix --force" "$home/code.log" || die "the VSIX was not installed"
  out=$(run_installer) || die "second install failed: $out"
  echo "$out"
  case "$out" in *"using $home/.local/bin/omc"*) ;; *) die "the installed omc was not reused" ;; esac
  case "$out" in *downloading*) die "omc was downloaded again" ;; esac
  rm -rf "$home"
}

cmd_e2e_setup() {
  [ "$(uname -s)" = Linux ] || die "e2e-setup runs on Linux only"
  case "$(uname -m)" in
    x86_64) code_arch=x64 code_sha=$VSCODE_SHA256_x64 ;;
    aarch64|arm64) code_arch=arm64 code_sha=$VSCODE_SHA256_arm64 ;;
    *) die "no omc release for $(uname -m)" ;;
  esac
  mkdir -p "$E2E_DIR"
  OMC_INSTALL_DIR="$E2E_DIR/bin" ./install.sh --omc-only
  cd "$E2E_DIR"

  if ! command -v xvfb-run >/dev/null; then
    sudo apt-get update -q
    sudo apt-get install -y -q --no-install-recommends xvfb libnss3 libgbm1 libgtk-3-0 libxss1 libsecret-1-0 \
      libxkbfile1 "$(apt-cache show libasound2t64 >/dev/null 2>&1 && echo libasound2t64 || echo libasound2)"
  fi

  # the scripted mock model the suite talks to, from the same omc release (stdlib Python only)
  mkdir -p ohmyc/tests/e2e
  fetch "https://raw.githubusercontent.com/buzzer-re/Oh-My-C/v$OMC_VERSION/tests/e2e/mock_openai.py" \
    ohmyc/tests/e2e/mock_openai.py "$MOCK_SHA256"

  fetch "https://update.code.visualstudio.com/$VSCODE_VERSION/linux-$code_arch/stable" vscode.tar.gz "$code_sha"
  tar xzf vscode.tar.gz
  local code="$E2E_DIR/VSCode-linux-$code_arch/code"
  [ -x "$code" ] || die "no VS Code binary at $code"

  export_env OMC_BIN "$E2E_DIR/bin/omc"
  export_env OHMYC_DIR "$E2E_DIR/ohmyc"
  export_env VSCODE_BIN "$code"
}

cmd_e2e() {
  [ -n "${OMC_BIN:-}" ] || die "run e2e-setup first (or set OMC_BIN, OHMYC_DIR and VSCODE_BIN)"
  node scripts/run-vscode-tests.mjs
}

cmd_package() {
  rm -rf dist
  node scripts/package-vsix.mjs
  (cd dist && sha256 ./*.vsix | sed 's| \*\{0,1\}\./| |' > SHA256SUMS && cat SHA256SUMS)
}

cmd_check_tag() {
  local tag=${1:?usage: check-tag <tag>} v
  v=$(version)
  [ "$tag" = "v$v" ] || die "tag $tag does not match package.json version $v"
  [ -n "$(cmd_notes "$v")" ] || die "CHANGELOG.md has no '## $v' section (or it is empty)"
}

# Everything under "## <version>" up to the next "## " heading, without the heading itself.
cmd_notes() {
  local v=${1:?usage: notes <version>}
  awk -v v="$v" '
    $0 ~ "^## " { if (on) exit; on = ($2 == v); next }
    on { print }
  ' CHANGELOG.md | sed -e '/./,$!d'
}

step=${1:-}
[ -n "$step" ] || { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
shift
case "$step" in
  deps) cmd_deps ;;
  test) cmd_test ;;
  plugin-omc) cmd_plugin_omc ;;
  installer) cmd_installer ;;
  e2e-setup) cmd_e2e_setup ;;
  e2e) cmd_e2e ;;
  package) cmd_package ;;
  check-tag) cmd_check_tag "$@" ;;
  notes) cmd_notes "$@" ;;
  *) die "unknown step: $step" ;;
esac
