# No package manager needed: `make deps` fetches the four pinned dev dependencies straight from
# registry.npmjs.org and checks their sha512 integrity (scripts/fetch-deps.mjs).
NODE ?= node
TSC   = $(NODE) node_modules/typescript/bin/tsc
VERSION = $(shell $(NODE) -p "require('./package.json').version")
VSIX  = dist/omcode-$(VERSION).vsix

.PHONY: all deps verify-deps compile test e2e vsix install clean

all: compile

deps:
	$(NODE) scripts/fetch-deps.mjs

verify-deps:
	$(NODE) scripts/verify-deps.mjs

compile: verify-deps
	$(TSC) -p tsconfig.json
	$(TSC) -p webview/tsconfig.json

test: compile
	$(NODE) --test "out/test/unit/**/*.test.js"

# Real omc + the ohmyc mock model in a headless VS Code (Xvfb, never the desktop session).
e2e: compile
	$(NODE) scripts/run-vscode-tests.mjs

vsix: compile
	$(NODE) scripts/package-vsix.mjs

# Desktop VS Code, the VS Code server in ~/.vscode-server and code-server, whichever exist (see install.sh).
install: vsix
	./install.sh --from $(VSIX)

clean:
	rm -rf out media/out dist
