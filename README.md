# OMCode

VS Code front end for [omc (oh-my-c)](../ohmyc). The chat lives in the **secondary side bar** (right side) and drives
`omc acp` over stdio: same agent, same sessions (`~/.omc/agent/sessions/`), same models and config as the omc TUI.

- Continues the newest session of the opened folder (`omcode.autoContinue`), or pick one with **Resume Session…**.
- Every file omc writes goes through VS Code: the file opens at the changed lines, written lines are highlighted
  (`omcode.followAgent`; reads and searches never move the editor), and a buffer with unsaved changes is never overwritten (omc is told to wait).
- Images: paste or drop screenshots into the composer, or use the attach button.
- Plan mode (`Alt+Shift+P`, `/plan`): the plan opens in the Markdown preview with Approve / Refine.
- `/` completes omc's commands, `@` completes files; **Add Selection to Chat** and **Add File to Chat** in the editor and
  explorer menus.
- **Open in omc TUI** hands the session to the real TUI in a terminal for what ACP does not expose
  (`/tree`, `/branch`, `/hub`, `/settings`, `/login`, `/goal`, `/loop`, `/btw`, `/context`, `/jobs`, …); closing the
  terminal or **Reopen here** brings it back.

## Pair Programming

`OMCode: Set Pair Programming Level…` (or the `Pair:` status bar item):

| Level | What waits for you |
|---|---|
| Off | nothing; omc writes directly |
| Simple | every write/edit: the proposed file opens at the change; approve or reject (optionally with a comment) |
| Medium | every hunk separately (CodeLens on each hunk, or the card in the chat); only approved hunks are written |
| High | omc must first propose each function/type/block with a line-by-line explanation (`mcp__omcode_propose`); approve, edit, or reject with feedback. Writes made of approved code go through; anything else falls back to hunk review |

Rejections and comments go back to the model as the tool's error, so it redoes the change. With any level on, every
shell command asks first, and the tools that write files without going through VS Code (subagents, `ast_edit`, LSP
code actions, `eval`, `debug`) are denied. Nothing touches the real file before you decide.

## Settings

| Setting | Default | |
|---|---|---|
| `omcode.omcPath` | `omc` | omc binary (19.2.1 or newer) |
| `omcode.extraArgs` | `[]` | extra flags for `omc acp` and the TUI hand-off, e.g. `["--model", "opus"]` |
| `omcode.agentDir` | `""` | passed as `OMC_CODING_AGENT_DIR` |
| `omcode.autoContinue` | `true` | open the folder's newest session on start |
| `omcode.followAgent` | `true` | open files omc writes and highlight the written lines (reads never move the editor) |
| `omcode.confirmShellCommands` | `false` | ask before shell commands when Pair Programming is off |
| `omcode.pairProgramming.level` | `off` | `off`, `simple`, `medium`, `high` |
| `omcode.trace` | `false` | log every ACP frame to the OMCode output channel |

## Building

No package manager is needed or used. The four dev dependencies (`typescript`, `@types/vscode`, `@types/node`,
`undici-types`) are pinned to exact versions and sha512 integrities in `scripts/verify-deps.mjs`; the extension has no
runtime dependencies.

```sh
make deps       # fetch the pinned tarballs from registry.npmjs.org, check integrity, unpack (no install scripts)
make            # verify-deps + tsc (extension and webview)
make test       # unit tests (node --test)
make e2e        # real omc + ohmyc's mock model in a headless VS Code under Xvfb (OHMYC_DIR, OMC_BIN, VSCODE_BIN)
make vsix       # omcode-<version>.vsix, packaged from an allowlist without vsce
make install    # code --install-extension omcode-<version>.vsix
```

`OMCODE_E2E_VISUAL=1 OMCODE_E2E_KEEP=1 make e2e` instead walks the chat through its main states and saves screenshots
in the kept temp dir (`shots/`). `npm ci --ignore-scripts` also works where npm exists (the lockfile matches the pins).
