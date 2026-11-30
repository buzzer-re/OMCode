# OMCode

VS Code front end for [omc (oh-my-c)](../ohmyc). The chat lives in the **secondary side bar** (right side) and drives
`omc acp` over stdio: same agent, same sessions (`~/.omc/agent/sessions/`), same models and config as the omc TUI.

- Continues the newest session of the opened folder (`omcode.autoContinue`), or pick one with **Resume Session…**.
- Every file omc writes goes through VS Code: the file opens at the changed lines, written lines are highlighted
  (`omcode.followAgent`; reads and searches never move the editor), and a buffer with unsaved changes is never overwritten (omc is told to wait).
- Images: paste or drop screenshots into the composer, or use the attach button (a picker with Up and Close buttons:
  check images across folders, Enter opens the focused folder or attaches the focused image).
- Plan mode (`Alt+Shift+P`, `/plan`): the plan opens in the Markdown preview with Approve / Refine.
- `/` completes omc's commands, `@` completes files; **Add Selection to Chat** and **Add File to Chat** in the editor and
  explorer menus. Attachments reach omc wrapped with their source (`<attachment source="src/a.c:10-20">` + a fenced block).
- `Ctrl+.` (`Cmd+.` on macOS) in the editor jumps to the chat composer, taking the selection along as an attachment;
  `Ctrl+.` in the chat jumps back to the editor. In the editor this takes over VS Code's Quick Fix shortcut (Quick Fix
  stays on the light bulb; rebind either in Keyboard Shortcuts if you prefer). The `{o}` button in the editor toolbar
  opens the chat too.
- **Hub** (gauge button in the chat's title bar, `/hub`, `/models`, `/usage`, `/providers`, `/login`, or the context %
  in the status bar), read from omc's own CLI so it shows what omc sees:
  - **Models**: every model omc can use, grouped by provider (context window, thinking, image input, $/1M tokens);
    click one to switch this session, **role** sets omc's `default`/`smol`/`slow`/`plan` model (`omc config set modelRoles`).
  - **Usage**: this session's context window and cost, plus each subscription's limits (5-hour, weekly, spend caps…) with
    reset times (`omc usage --json`; ↻ bypasses omc's 5-minute cache).
  - **Providers**: signed-in accounts (log out) and every provider omc can log in to; **Log in** runs `omc login` in a
    terminal and omc restarts afterwards to load the new models.
- Code is syntax-colored (code blocks, write previews, diffs, shell commands) and command output keeps its ANSI colors.
- **Autocomplete**: pause while typing (`omcode.autocomplete.delay`, 1.5 s) and the code around the cursor goes to a
  hidden fork of the current chat, so suggestions know the conversation; the answer appears as ghost text, **Tab**
  accepts. Only typing triggers it: clicking or moving around cancels. `Cmd+; Cmd+;` (`Ctrl+; Ctrl+;`) asks right away;
  marked code is sent as the focus ("implement this TODO"). Whether you took a suggestion goes back to the fork with the
  next request. The fork runs in its own `omc acp --no-tools` process (it cannot run tools or touch files, and never
  waits for the chat), with thinking off by default (`omcode.autocomplete.thinking`, `omcode.autocomplete.model`); it
  is re-forked when the chat moves on, never listed or continued, and deleted when replaced. The model is told to
  answer with one `<completion>` element only; anything else is ignored.
- **Goal mode** (`/goal <objective>`): omc keeps working on its own, turn after turn, until it verifies the objective is done
  and calls its goal tool (`mcp__omcode_goal`), with the same prompts and rules as omc's TUI: the goal context on every
  prompt, a hidden continuation after each turn, Stop pauses, a continuation without progress pauses, an optional token
  budget. A strip above the composer shows status, spend and Pause/Resume/Drop. `/goal show|pause|resume|drop|budget
  <N|off>|set <objective>`; `/guided-goal [idea]` has the agent shape the goal with you first. omc's ACP server has no
  goal mode, so OMCode runs this loop itself; the goal is kept per session and comes back paused.
- The `/` menu lists only what works in VS Code. **Open in omc TUI** hands the session to the real TUI in a terminal
  for the TUI-only commands (`/tree`, `/branch`, `/settings`, `/loop`, `/btw`, `/context`, `/jobs`, …); closing the
  terminal or **Reopen here** brings it back.

## Pair Programming

`OMCode: Set Pair Programming Level…` (or the `Pair:` status bar item):

| Level | What waits for you |
|---|---|
| Off | nothing; omc writes directly |
| Simple | every write/edit is typed into the file where it goes; approve or reject the whole change (optionally with a comment) |
| Medium | the same, but every hunk is decided separately (CodeLens on each hunk, inline comments, or the card in the chat); only approved hunks are written |
| High | omc must first propose each function/type/block (`mcp__omcode_propose`). It is typed live into your file at the line where it goes, one line at a time, with omc's note for each line at the end of the line; the rest of the file dims. Writes made of approved code go through; anything else falls back to hunk review |

**Live coding.** Proposed code is typed into the real editor buffer and never saved: when you decide, the buffer is
reverted and only the approved result reaches disk (through omc's own write). Removed lines stay visible, struck
through, above their replacement. While something is staged, `files.autoSave` is switched off and restored afterwards;
a file with unsaved changes of yours is never used (the proposal is shown in the chat only, and writes to it wait).

| Key (in the editor, while staged) | |
|---|---|
| `Ctrl+Enter` | approve (High) / approve or submit the review |
| `Alt+X` | object to the current line: an inline comment opens on it; what you type goes back to omc with the line quoted |
| `Alt+R` | reject with feedback (inline comment at the top of the change) |
| `Alt+]` / `Alt+[` | skip the typing / rewind and type it again |

Edit in place: change the typed code directly in the editor (or **Edit in file** in the chat) and approve; omc is told
to write your version. The transcript keeps one compact entry per proposal (`◆ div() proposal · waiting for you`); the
**Now playing** dock above the composer shows LIVE / PAUSED / YOUR TURN, progress, ⏮ ⏯ ⏭, 1x/3x speed, the current
line's note and the decisions, and the status bar mirrors that note while omc types. A pending review gets a
"Waiting for you in file:line →" pill that jumps to it. Rejections and comments go back to the model as the tool's
error, so it redoes the change; a revised proposal
of the same function shows `rev N` and the lines that changed glow. With any level on, every shell command asks first,
and the tools that write files without going through VS Code (subagents, `ast_edit`, LSP code actions, `eval`, `debug`)
are denied.

## Settings

| Setting | Default | |
|---|---|---|
| `omcode.omcPath` | `omc` | omc binary (19.2.1 or newer) |
| `omcode.extraArgs` | `[]` | extra flags for `omc acp` and the TUI hand-off, e.g. `["--model", "opus"]` |
| `omcode.agentDir` | `""` | passed as `OMC_CODING_AGENT_DIR` |
| `omcode.autoContinue` | `true` | open the folder's newest session on start |
| `omcode.followAgent` | `true` | open files omc writes and highlight the written lines (reads never move the editor) |
| `omcode.editorContext` | `true` | attach the date/time and the file open in the editor (path, language, cursor line, selection, unsaved) to every message; sent as a `<system-reminder>` block, hidden in the chat |
| `omcode.autocomplete.enabled` | `true` | ghost-text suggestions from a hidden fork of the chat after a typing pause |
| `omcode.autocomplete.delay` | `1500` | typing pause (ms) before asking |
| `omcode.autocomplete.model` | `""` | `provider/id` for suggestions (empty: the chat's model) |
| `omcode.autocomplete.thinking` | `off` | thinking level for suggestions (empty: the chat's) |
| `omcode.confirmShellCommands` | `false` | ask before shell commands when Pair Programming is off |
| `omcode.pairProgramming.level` | `off` | `off`, `simple`, `medium`, `high` |
| `omcode.pairProgramming.typingSpeed` | `4` | lines per second for live typing; `0` shows everything at once |
| `omcode.pairProgramming.dimFile` | `true` | dim the rest of the file while a proposal is typed |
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
make vsix       # dist/omcode-<version>.vsix, packaged from an allowlist without vsce
make install    # make vsix, then ./install.sh --from dist/omcode-<version>.vsix
```

`./install.sh` installs into every target present on the machine: desktop VS Code (`code`), the VS Code server in
`~/.vscode-server` (Remote-SSH, tunnels, `code serve-web`; `$VSCODE_AGENT_FOLDER` overrides) and coder's
`code-server`. Without arguments it builds from source first; `--from dist` installs the newest
`dist/omcode-*.vsix` as is (no node needed); `--from FILE.vsix` installs that file.

```sh
./install.sh               # build, then install everywhere
./install.sh --from dist   # install the already built VSIX

`OMCODE_E2E_VISUAL=1 OMCODE_E2E_KEEP=1 make e2e` instead walks the chat through its main states and saves screenshots
in the kept temp dir (`shots/`). `npm ci --ignore-scripts` also works where npm exists (the lockfile matches the pins).
