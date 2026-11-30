// Tiny DOM construction helpers. Strings are always appended as text nodes, never parsed as HTML.

export type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const k of kids) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
}

export function btn(label: Child, cls: string, onClick: (ev: MouseEvent) => void, title?: string): HTMLButtonElement {
  const b = h("button", cls, label);
  b.type = "button";
  if (title) {
    b.title = title;
    b.setAttribute("aria-label", title);
  }
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick(ev);
  });
  return b;
}

/** Clickable inline element (no href, so the webview never navigates). */
export function clickable(el: HTMLElement, onActivate: () => void): HTMLElement {
  el.tabIndex = 0;
  el.setAttribute("role", "link");
  el.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    onActivate();
  });
  el.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      onActivate();
    }
  });
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

const ICONS: Record<string, string[]> = {
  plus: ["M8 3v10", "M3 8h10"],
  history: ["M2.8 9.5A5.5 5.5 0 1 0 3.6 4.6", "M3.2 1.8v3.2h3.2", "M8 5v3.2l2.2 1.4"],
  terminal: ["M2 3.5h12v9H2z", "M4.5 6.5l2 1.5-2 1.5", "M8 10h3.5"],
  image: ["M2 3.5h12v9H2z", "M2.5 11l3.5-3.5 3 3 1.8-1.8 2.7 2.7", "M10.5 6.2h.01"],
  send: ["M8 13V3", "M4 7l4-4 4 4"],
  stop: ["M5 5h6v6H5z"],
  copy: ["M5.5 5.5h7v8h-7z", "M3.5 10.5v-8h7"],
  diff: ["M5 2.5v7", "M1.5 6h7", "M8 13.5h6", "M11 3v6"],
  close: ["M4 4l8 8", "M12 4l-8 8"],
};

export function icon(name: keyof typeof ICONS | string, filled = false): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name] ?? []) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    p.setAttribute("fill", filled ? "currentColor" : "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.3");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    svg.append(p);
  }
  return svg;
}
