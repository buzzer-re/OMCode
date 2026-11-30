// Image picker behind the composer's attach button: a QuickPick file browser (folders + images) with Up / Attach /
// Close buttons in its title bar. VS Code's own open dialog falls back to its "simple dialog" on remotes and
// code-server, which has no close button.
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

interface Entry extends vscode.QuickPickItem {
  uri: vscode.Uri;
  dir: boolean;
}

const UP: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("arrow-up"), tooltip: "Parent folder" };
const CLOSE: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("close"), tooltip: "Close (Esc)" };

/** Folder the next picker opens in: where the previous pick happened. */
let lastDir: vscode.Uri | undefined;

function shown(dir: vscode.Uri): string {
  if (dir.scheme !== "file") return dir.path;
  const home = os.homedir();
  return dir.fsPath === home || dir.fsPath.startsWith(home + path.sep) ? "~" + dir.fsPath.slice(home.length) : dir.fsPath;
}

/** Lets the user check images across folders; resolves with the checked ones ([] when closed). */
export function pickImages(start: vscode.Uri): Promise<vscode.Uri[]> {
  const qp = vscode.window.createQuickPick<Entry>();
  qp.canSelectMany = true;
  qp.placeholder = "Check images · Enter opens a folder · type /path/ to jump";
  qp.buttons = [UP, CLOSE];
  const chosen = new Map<string, vscode.Uri>();
  const { promise, resolve } = Promise.withResolvers<vscode.Uri[]>();
  let dir = lastDir ?? start;
  let seq = 0;
  let syncing = false;

  const title = (): void => {
    qp.title = `Attach images · ${shown(dir)}${chosen.size ? ` · ${chosen.size} selected` : ""}`;
  };

  const load = async (to: vscode.Uri): Promise<void> => {
    const my = ++seq;
    qp.busy = true;
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(to);
    } catch (e) {
      if (my !== seq) return;
      qp.busy = false;
      void vscode.window.showWarningMessage(`Cannot open ${shown(to)}: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (my !== seq) return;
    dir = to;
    const items: Entry[] = [];
    for (const [name, type] of entries) {
      if (name.startsWith(".")) continue;
      const uri = vscode.Uri.joinPath(to, name);
      if (type & vscode.FileType.Directory) items.push({ label: name, iconPath: new vscode.ThemeIcon("folder"), uri, dir: true });
      else if (IMAGE_EXTS.has(path.extname(name).slice(1).toLowerCase())) items.push({ label: name, iconPath: new vscode.ThemeIcon("file-media"), uri, dir: false });
    }
    items.sort((a, b) => Number(b.dir) - Number(a.dir) || a.label.localeCompare(b.label));
    syncing = true;
    qp.items = items;
    qp.selectedItems = items.filter((i) => chosen.has(i.uri.toString()));
    // something is focused, so Enter works without arrow keys first (opens the folder / attaches the image)
    qp.activeItems = items.slice(0, 1);
    qp.value = "";
    syncing = false;
    qp.busy = false;
    title();
  };

  const parent = (): vscode.Uri | undefined => {
    const up = vscode.Uri.joinPath(dir, "..");
    return up.path === dir.path ? undefined : up;
  };

  const finish = (uris: vscode.Uri[]): void => {
    lastDir = dir;
    resolve(uris);
    qp.hide();
  };

  qp.onDidChangeSelection((sel) => {
    if (syncing) return;
    const folder = sel.find((i) => i.dir);
    if (folder) {
      void load(folder.uri);
      return;
    }
    const picked = new Set(sel.map((i) => i.uri.toString()));
    for (const it of qp.items) {
      const k = it.uri.toString();
      if (picked.has(k)) chosen.set(k, it.uri);
      else chosen.delete(k);
    }
    title();
  });
  qp.onDidAccept(() => {
    if (chosen.size) return finish([...chosen.values()]);
    const focused = qp.activeItems[0];
    if (focused?.dir) void load(focused.uri);
    else if (focused) finish([focused.uri]);
  });
  qp.onDidTriggerButton((b) => {
    if (b === UP) {
      const up = parent();
      if (up) void load(up);
    } else if (b === CLOSE) qp.hide();
  });
  qp.onDidChangeValue((v) => {
    if (!v.startsWith("/") || !v.endsWith("/")) return;
    const target = dir.with({ path: v });
    void vscode.workspace.fs.stat(target).then(
      (st) => {
        if (st.type & vscode.FileType.Directory) void load(target);
      },
      () => undefined,
    );
  });
  qp.onDidHide(() => {
    resolve([]);
    qp.dispose();
  });

  title();
  qp.show();
  void load(dir);
  return promise;
}
