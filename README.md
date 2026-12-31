# OMCode

[![CI](https://github.com/buzzer-re/OMCode/actions/workflows/ci.yml/badge.svg)](https://github.com/buzzer-re/OMCode/actions/workflows/ci.yml)
[![Release](https://github.com/buzzer-re/OMCode/actions/workflows/release.yml/badge.svg)](https://github.com/buzzer-re/OMCode/actions/workflows/release.yml)

OMCode puts the [omc](https://github.com/buzzer-re/Oh-My-C) coding agent inside VS Code. The chat sits in the secondary side bar and talks to `omc acp`, so it is the same agent you run in the terminal, with the same sessions, models, logins and config. OMCode adds the editor around it: the files omc writes open as it writes them, and with Pair Programming on, every change waits for your review in the file where it goes.

![OMCode in VS Code: omc proposes a function, typed into the file with a note on every line](docs/images/overview.png)

[Releases](https://github.com/buzzer-re/OMCode/releases) | [Changelog](CHANGELOG.md) | [omc](https://github.com/buzzer-re/Oh-My-C) | [Issues](https://github.com/buzzer-re/OMCode/issues)

## Install

On macOS (Apple silicon) and Linux, one command installs everything:

```sh
curl -fsSL https://raw.githubusercontent.com/buzzer-re/OMCode/main/install.sh | bash
```

It downloads the latest OMCode release, checks it against the release's `SHA256SUMS` and installs it into VS Code, the VS Code server in `~/.vscode-server` (Remote-SSH, tunnels) and code-server, whichever it finds. On macOS you don't need the `code` command on your `PATH`.

On any system, Windows included, you can also download the `.vsix` from the [latest release](https://github.com/buzzer-re/OMCode/releases/latest) and choose **Install from VSIX…** in the Extensions view's `...` menu.

You don't have to install omc. If you already have it, OMCode uses yours. If not, OMCode downloads it the first time you open a folder and checks it against the sha256 pinned in the source. It goes where omc's own installer puts it (`~/.local/bin/omc`, or `%LOCALAPPDATA%\Programs\omc` on Windows), so you can run it in a terminal too. If your omc is older than 19.9.0, OMCode offers to update it.

Intel Macs are the exception: omc has no prebuilt binary for them, so you have to [build it](https://github.com/buzzer-re/Oh-My-C#installing) first.

## Getting started

Open a folder and click the `{o}` button in the editor toolbar, or press Ctrl+Alt+I (Cmd+Alt+I on macOS). The chat opens on the right and continues the newest session of that folder; **Resume Session…** in the chat's title bar picks another one.

If omc already works in your terminal, there is nothing else to set up. Otherwise open the Hub (the gauge button at the top of the chat), go to Providers and click Log in. It runs `omc login` in a terminal, where you can sign in with a subscription you already have or paste an API key, and the models show up when it finishes. To run another omc than the one on your `PATH`, point `omcode.omcPath` at it.

## Pair Programming

Most of the time you want omc to just write the code. For the code that has to be right, Pair Programming makes it wait for you. Set the level with the `Pair:` item in the status bar or **OMCode: Set Pair Programming Level…**:

| Level | What waits for you |
|---|---|
| Off | Nothing. omc writes files directly. |
| Simple | Every change is typed into the file where it goes, and you approve or reject it as a whole, with an optional comment. |
| Medium | The same, but you decide every hunk on its own, from the CodeLens above it or from the card in the chat. Only the hunks you approve are written. |
| High | omc has to propose each function before it writes it. The proposal is typed into your file one line at a time, with omc's reason for each line at the end of the line, and the rest of the file dims. Code you approved is written without another review. |

|![A revised proposal in Pair High: the bounds check added after an objection glows as changed](docs/images/pair-high.png)|
|:--:|
|Pair High, revision 2. The first proposal copied a caller's path into a 108-byte `sun_path` without checking its length. One Alt+X on that line, a sentence about why, and the revision adds the check. The changed lines glow.|

The proposed code goes into the real editor buffer but is never saved. When you decide, the buffer goes back to what it was and only the approved result reaches the disk, through omc's own write. You can also change the typed code yourself and approve that; omc is told to write your version. If you have unsaved changes in a file, OMCode leaves that buffer alone: the proposal shows only in the chat and the write waits.

| Key (in the editor, while something waits for you) | |
|---|---|
| Ctrl+Enter | approve, or submit the review |
| Alt+X | object to the current line; what you type goes back to omc with the line quoted |
| Alt+R | reject with a comment |
| Alt+] / Alt+[ | skip the typing / rewind and type it again |

|![Pair Medium: five hunks approved, hunk 6 waiting, with its CodeLens in the editor](docs/images/pair-medium.png)|
|:--:|
|Pair Medium. Each hunk has its own Approve, Reject and comment. A rejected hunk's comment goes back to omc, which answers with a new hunk.|

A rejection or a comment reaches the model as the tool's error, so it redoes that part. With any level on, every shell command asks first, and the tools that would write files behind VS Code's back (subagents, `ast_edit`, LSP code actions, `eval`, `debug`) are turned off.

## Goal mode and long tasks

`/goal <objective>` keeps omc working turn after turn until it has checked that the objective is met, for example `/goal make passes and ./test.sh proves a round trip`. A strip above the composer shows the goal, the tokens it used and Pause, Resume and Drop. A turn that makes no progress pauses the goal, and `/goal budget <N>` caps what it may spend. `/guided-goal` has omc shape the objective with you first.

With Pair Programming off, you can also hand omc a whole task in one message. It keeps its own todo list, reads what it needs, writes the code, runs the build and the tests, fixes what broke and commits when you asked it to. The editor follows every file it writes, and **Review** at the end of the turn opens everything the turn changed as one diff.

| ![A goal checked and complete: make and ./test.sh pass](docs/images/goal.png) | ![omc's todo list checked off after a build, a fix, the tests and a commit](docs/images/agent.png) |
|:--:|:--:|
| The goal ends only after `make` and `./test.sh` pass | One request: a todo list, a failed build fixed, the tests, a commit |

Plan mode (Alt+Shift+P or `/plan`) keeps omc read-only while it writes a plan. The plan opens in the Markdown preview next to your code, with Approve and Refine.

## Autocomplete

Stop typing for a moment and OMCode sends the code around the cursor to a hidden fork of the current chat. The suggestion appears as ghost text and Tab takes it. Because the fork has read the conversation, it knows the function you and omc wrote ten minutes ago.

|![Ghost text completing case A_UNIX: with the function from earlier in the chat](docs/images/autocomplete.png)|
|:--:|
|`open_unix_connect()` came from earlier in the chat; the suggestion already knows it|

Only typing triggers it, so clicking around or moving the cursor never asks for a suggestion. Ctrl+; Ctrl+; (Cmd+; Cmd+; on macOS) asks right away, and marked code is sent as the thing to do ("implement this TODO"). The fork runs in its own `omc acp --no-tools` process: it cannot run tools or touch files, and it never makes the chat wait. Thinking is off for it by default, and `omcode.autocomplete.model` can point it at a faster model.

## Everything else

A file omc writes opens at the changed lines, and they stay highlighted for a moment. Reads and searches never move the editor, and a buffer with unsaved changes is never overwritten: omc is told to wait.

Ctrl+. (Cmd+. on macOS) jumps from the editor to the chat with the selection attached, and back. **Add Selection to Chat** and **Add File to Chat** are in the editor and explorer menus, `@` completes files and `/` completes commands. Every message also carries the file open in the editor and the cursor line; `omcode.editorContext` turns that off. You can paste or drop screenshots into the composer too.

The Hub lists every model omc can use (context window, thinking, image input, price per million tokens), this session's usage, your subscriptions' limits and the providers you are logged in to. It reads all of it from omc's own CLI, so it shows what omc sees. Clicking a model switches the session, and **role** sets omc's `default`, `smol`, `slow` or `plan` model.

`/switch-folder` opens a session of any other folder in this one, and from then on `/resume` lists it in both. To move a conversation to another machine, run `/export-transcript`, copy the file and run `/import-transcript` there: images, artifacts and `local://` files come along, and the old machine's folders become the new one's (`--map OLD=NEW` for any other folder). The files are the ones omc's own commands write and read. The file holds the whole conversation, so share it with care. `/export` writes a web page to read instead.

**Open in omc TUI** hands the session to the real TUI for the commands only it has (`/tree`, `/branch`, `/settings` and the rest). Close the terminal or click **Reopen here** to bring it back.

|![The Hub: the session's model and thinking level on top, every model omc knows below](docs/images/hub.png)|
|:--:|
|The Hub|

## Settings

| Setting | Default | |
|---|---|---|
| `omcode.omcPath` | `omc` | the omc binary (19.9.0 or newer) |
| `omcode.extraArgs` | `[]` | extra flags for `omc acp` and the TUI hand-off, e.g. `["--model", "opus"]` |
| `omcode.agentDir` | `""` | passed to omc as `OMC_CODING_AGENT_DIR` |
| `omcode.autoContinue` | `true` | open the folder's newest session on start |
| `omcode.followAgent` | `true` | open the files omc writes and highlight the written lines |
| `omcode.editorContext` | `true` | send the date and time and the open file (path, language, cursor line, selection) with every message, hidden in the chat |
| `omcode.autocomplete.enabled` | `true` | ghost-text suggestions after a typing pause |
| `omcode.autocomplete.delay` | `1500` | the typing pause in milliseconds |
| `omcode.autocomplete.model` | `""` | `provider/id` for suggestions; empty uses the chat's model |
| `omcode.autocomplete.thinking` | `off` | thinking level for suggestions; empty uses the chat's |
| `omcode.confirmShellCommands` | `false` | ask before shell commands when Pair Programming is off |
| `omcode.pairProgramming.level` | `off` | `off`, `simple`, `medium` or `high` |
| `omcode.pairProgramming.typingSpeed` | `4` | lines per second for the live typing; `0` shows everything at once |
| `omcode.pairProgramming.dimFile` | `true` | dim the rest of the file while a proposal is typed |
| `omcode.trace` | `false` | log every ACP frame to the OMCode output channel |

## Building

You need Node.js 22 or newer and make. There is no package manager involved: the four dev dependencies (`typescript`, `@types/vscode`, `@types/node`, `undici-types`) are pinned to exact versions and sha512 integrities in `scripts/verify-deps.mjs`, `make deps` downloads them from registry.npmjs.org and checks them, and the extension has no runtime dependencies.

```sh
git clone https://github.com/buzzer-re/OMCode && cd OMCode
make deps       # fetch the pinned dev dependencies
make test       # compile, then the unit tests
make e2e        # real omc and ohmyc's mock model in a headless VS Code under Xvfb (OHMYC_DIR, OMC_BIN, VSCODE_BIN)
make vsix       # dist/omcode-<version>.vsix, packaged without vsce
make install    # make vsix, then ./install.sh --from dist/omcode-<version>.vsix
```

`./install.sh` from a clone builds first, and also sets up omc when it is missing. `--from dist` installs the newest `dist/omcode-*.vsix` as it is, `--from FILE.vsix` installs that file and `--from release` downloads the latest release.

### Releasing

CI runs the unit tests on Linux, macOS and Windows, the installer on Linux and macOS, and the end-to-end suite on Linux against the omc release that `install.sh` pins. `scripts/ci.sh` does every step, so you can run them locally too. Everything it downloads is checked against a hash in this repository.

To release, set the version in `package.json`, add a `## <version>` section to `CHANGELOG.md` and push a tag `v<version>`. The release workflow runs CI on the tag and creates the GitHub release with the VSIX and `SHA256SUMS`. It can publish the same file to two stores:

- VS Code Marketplace: on the [publisher page](https://marketplace.visualstudio.com/manage), add a Trusted Publishing policy for owner `buzzer-re`, repository `OMCode` and workflow `release.yml`, then set the repository variable `PUBLISH_MARKETPLACE` to `true`. There is no token to store.
- Open VSX: set the secret `OVSX_PAT` to an access token from [open-vsx.org](https://open-vsx.org).

To move to a newer omc, change its version and hashes in `install.sh` and `src/omc/install.ts`, `MIN_OMC_VERSION` in `src/omc/launcher.ts` and the mock model's hash in `scripts/ci.sh`, then run the end-to-end suite.

## License

[MIT](LICENSE)
