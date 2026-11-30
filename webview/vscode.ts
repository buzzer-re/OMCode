import type { WebviewMessage } from "../src/shared/protocol.js";

declare function acquireVsCodeApi(): {
  postMessage(m: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
};

const api = acquireVsCodeApi();

export function post(msg: WebviewMessage): void {
  api.postMessage(msg);
}

export function getPersisted(): unknown {
  return api.getState();
}

export function setPersisted(state: unknown): void {
  api.setState(state);
}
