// The chat webview (Activity Bar → OMCode → Chat).
import * as crypto from "node:crypto";
import * as vscode from "vscode";
import type { HostMessage, WebviewMessage } from "../shared/protocol";

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "omcode.chat";
  private view?: vscode.WebviewView;
  private ready = false;
  private readonly early: HostMessage[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (m: WebviewMessage) => void,
    private readonly onReady: () => void,
  ) {}

  get isReady(): boolean {
    return this.ready && !!this.view;
  }

  get visible(): boolean {
    return !!this.view?.visible;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: WebviewMessage) => {
      if (m.type === "ready") {
        this.ready = true;
        this.onReady();
        for (const p of this.early.splice(0)) void view.webview.postMessage(p);
        return;
      }
      this.onMessage(m);
    });
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
    });
  }

  post(m: HostMessage): void {
    if (this.view && this.ready) void this.view.webview.postMessage(m);
    // composer actions sent while the view is still loading (first Ctrl+. with a selection) wait for it; transcript
    // state does not need to, the view gets a full reset when ready
    else if (m.type === "addAttachment" || m.type === "insertText" || m.type === "focusComposer") this.early.push(m);
  }

  async reveal(): Promise<void> {
    if (this.view) this.view.show(true);
    else await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
  }

  /** Moves keyboard focus into the chat's composer (opening the view if needed). */
  async focus(): Promise<void> {
    await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
    this.post({ type: "focusComposer" });
  }

  private html(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "chat.css"));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "out", "webview", "main.js"));
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
      `font-src ${webview.cspSource}`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>OMCode</title>
</head>
<body>
<div id="app"></div>
<script type="module" nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}
