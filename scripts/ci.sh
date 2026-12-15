#!/usr/bin/env bash
# Every CI and release step, so the workflows only call this script and a checkout can run the same thing.
#
#   scripts/ci.sh deps                 fetch the pinned dev dependencies (scripts/fetch-deps.mjs)
#   scripts/ci.sh test                 verify the pins, compile the extension and the webview, run the unit tests
#   scripts/ci.sh e2e-setup            Linux: omc, ohmyc's mock model and VS Code into $E2E_DIR, Xvfb from apt
#   scripts/ci.sh e2e                  the end-to-end suite against them (scripts/run-vscode-tests.mjs)
#   scripts/ci.sh package              dist/omcode-<version>.vsix and dist/SHA256SUMS
#   scripts/ci.sh check-tag <tag>      the tag is v<package.json version> and CHANGELOG.md has that version
#   scripts/ci.sh notes <version>      the CHANGELOG.md section of that version, for the release page
#
# The e2e suite runs against pinned releases, so a run is reproducible; bump them here after trying a new one.
set -euo pipefail

cd "$(dirname "$0")/.."

OMC_VERSION=${OMC_VERSION:-19.4.11}     # buzzer-re/Oh-My-C release the e2e suite runs
VSCODE_VERSION=${VSCODE_VERSION:-1.148.0}
E2E_DIR=${E2E_DIR:-${RUNNER_TEMP:-/tmp}/omcode-e2e-deps}

die() { echo "ci.sh: $*" >&2; exit 1; }

version() { node -p "require('./package.json').version"; }

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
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
  node scripts/verify-deps.mjs
  node node_modules/typescript/bin/tsc -p tsconfig.json
  node node_modules/typescript/bin/tsc -p webview/tsconfig.json
  node --test "out/test/unit/**/*.test.js"
}

cmd_e2e_setup() {
  [ "$(uname -s)" = Linux ] || die "e2e-setup runs on Linux only"
  case "$(uname -m)" in
    x86_64) omc_arch=x86_64 code_arch=x64 ;;
    aarch64|arm64) omc_arch=arm64 code_arch=arm64 ;;
    *) die "no omc release for $(uname -m)" ;;
  esac
  mkdir -p "$E2E_DIR"
  cd "$E2E_DIR"

  if ! command -v xvfb-run >/dev/null; then
    sudo apt-get update -q
    sudo apt-get install -y -q --no-install-recommends xvfb libnss3 libgbm1 libgtk-3-0 libxss1 libsecret-1-0 \
      libxkbfile1 "$(apt-cache show libasound2t64 >/dev/null 2>&1 && echo libasound2t64 || echo libasound2)"
  fi

  # omc, checked against the release's SHA256SUMS like omc's own installer does
  local base="https://github.com/buzzer-re/Oh-My-C/releases/download/v$OMC_VERSION"
  local tarball="omc-$OMC_VERSION-linux-$omc_arch.tar.gz"
  curl -fsSL -o "$tarball" "$base/$tarball"
  curl -fsSL -o SHA256SUMS "$base/SHA256SUMS"
  grep " $tarball\$" SHA256SUMS | sha256 -c - >/dev/null || die "$tarball does not match SHA256SUMS"
  tar xzf "$tarball"
  local omc
  omc=$(find "$E2E_DIR" -name omc -type f -perm -u+x | head -n 1)
  [ -n "$omc" ] || die "no omc binary in $tarball"
  "$omc" --version

  # the scripted mock model the suite talks to, from the same omc release (stdlib Python only)
  mkdir -p ohmyc/tests/e2e
  curl -fsSL -o ohmyc/tests/e2e/mock_openai.py \
    "https://raw.githubusercontent.com/buzzer-re/Oh-My-C/v$OMC_VERSION/tests/e2e/mock_openai.py"

  curl -fsSL -o vscode.tar.gz "https://update.code.visualstudio.com/$VSCODE_VERSION/linux-$code_arch/stable"
  tar xzf vscode.tar.gz
  local code="$E2E_DIR/VSCode-linux-$code_arch/code"
  [ -x "$code" ] || die "no VS Code binary at $code"

  export_env OMC_BIN "$omc"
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
[ -n "$step" ] || { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
shift
case "$step" in
  deps) cmd_deps ;;
  test) cmd_test ;;
  e2e-setup) cmd_e2e_setup ;;
  e2e) cmd_e2e ;;
  package) cmd_package ;;
  check-tag) cmd_check_tag "$@" ;;
  notes) cmd_notes "$@" ;;
  *) die "unknown step: $step" ;;
esac
