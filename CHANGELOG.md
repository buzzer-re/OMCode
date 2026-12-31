# Changelog

## 0.5.0

The first public release, for VS Code 1.106 or newer.

- One command installs it: `curl -fsSL https://raw.githubusercontent.com/buzzer-re/OMCode/main/install.sh | bash`.
- omc comes along: OMCode uses the one you have, downloads omc 19.9.0 when there is none, and offers to update one that is older.
- The chat lives in the secondary side bar and runs `omc acp`, so it shares sessions, models, logins and config with the omc TUI. It reopens the folder's newest session on start.
- Pair Programming has four levels. Off lets omc write files directly. Simple and Medium turn every change into a review of the whole file or of each hunk, and only what you approve is written. High makes omc propose each function first, typed live into your file with a note on every line; you can object to a line (Alt+X), edit the code in place or approve it (Ctrl+Enter).
- `/goal <objective>` keeps omc working turn after turn until it has checked that the objective is met, with Pause, Resume and an optional token budget.
- Autocomplete: when you stop typing, a hidden fork of the current chat suggests the rest as ghost text, so suggestions know what you and omc talked about. Tab accepts.
- Files omc writes open at the changed lines, which stay highlighted. Reads and searches never move the editor, and a file with unsaved changes is never overwritten.
- `/switch-folder` opens a session of another folder here, and both folders list it. `/export-transcript` and `/import-transcript` move a whole session to another machine, in the same file format as omc's.
- Plan mode (Alt+Shift+P or `/plan`) opens the plan in the Markdown preview with Approve and Refine.
- Ctrl+. takes the selection to the chat; the Hub lists models, usage and providers as omc sees them; images can be pasted or dropped into the composer; Open in omc TUI hands the session to the terminal and back.
