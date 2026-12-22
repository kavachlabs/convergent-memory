import { PANEL_PORT, type PanelView } from "../protocol";
import { INITIAL_UI, STATUS_LABEL, mount, viewTree, type UiState } from "./render";

export interface PanelPort {
  postMessage(message: unknown): void;
  onMessage: { addListener(fn: (m: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}

function escapeAttr(val: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(val)
    : val.replace(/["\\]/g, "\\$&");
}

function setsEqual(a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean {
  const prev = a ?? new Set<string>();
  if (prev.size !== b.size) return false;
  for (const x of b) if (!prev.has(x)) return false;
  return true;
}

export function mountPanel(doc: Document, port: PanelPort): void {
  const root = doc.getElementById("root")!;
  const statusLive = doc.getElementById("status-live");
  const errorLive = doc.getElementById("error-live");
  let last: PanelView | null = null;
  let ui: UiState = INITIAL_UI;
  let lastStatusText = statusLive?.textContent ?? "";
  let lastErrorText = errorLive?.textContent ?? "";

  function syncLiveRegions(v: PanelView): void {
    const nextStatus = STATUS_LABEL[v.status];
    if (statusLive && nextStatus !== lastStatusText) {
      lastStatusText = nextStatus;
      statusLive.textContent = nextStatus;
    }
    const nextError = v.error ?? "";
    if (errorLive && nextError !== lastErrorText) {
      lastErrorText = nextError;
      errorLive.textContent = nextError;
    }
  }

  function syncOverflow(): boolean {
    const next = new Set<string>();
    for (const summary of root.querySelectorAll<HTMLElement>(".claim-summary[data-key]")) {
      const id = summary.dataset.key;
      if (!id) continue;
      if (ui.expanded.has(id)) {
        if (ui.overflowing?.has(id)) next.add(id);
      } else if (summary.scrollHeight > summary.clientHeight) {
        next.add(id);
      }
    }
    if (setsEqual(ui.overflowing, next)) return false;
    ui = { ...ui, overflowing: next };
    return true;
  }

  function render(): void {
    if (!last) return;
    const active = doc.activeElement as HTMLElement | null;
    const focusAttrKey = active?.dataset?.focusKey;
    const focusAction = active?.dataset?.action;
    const focusKey = active?.dataset?.key;

    root.replaceChildren(...(mount(doc as never, viewTree(last, ui)) as Node[]));
    if (syncOverflow()) {
      root.replaceChildren(...(mount(doc as never, viewTree(last, ui)) as Node[]));
    }
    syncLiveRegions(last);

    if (focusAttrKey) {
      root.querySelector<HTMLElement>(`[data-focus-key="${escapeAttr(focusAttrKey)}"]`)?.focus();
    } else if (focusAction) {
      const sel = `[data-action="${escapeAttr(focusAction)}"]` + (focusKey ? `[data-key="${escapeAttr(focusKey)}"]` : "");
      root.querySelector<HTMLElement>(sel)?.focus();
    }
  }

  root.addEventListener("click", (ev) => {
    const t = (ev.target as Element | null)?.closest<HTMLElement>("[data-action]");
    if (!t) return;
    switch (t.dataset.action) {
      case "open-options":
        port.postMessage({ type: "open_options" });
        break;
      case "show-more":
        ui = { ...ui, elsewhereOpen: !ui.elsewhereOpen };
        render();
        break;
      case "toggle-summary": {
        const id = t.dataset.key ?? "";
        const next = new Set(ui.expanded);
        if (!next.delete(id)) next.add(id);
        ui = { ...ui, expanded: next };
        render();
        break;
      }
    }
  });

  port.onMessage.addListener((m: unknown) => {
    if ((m as { type?: unknown })?.type !== "view") return;
    const v = m as PanelView;
    if (last?.room !== v.room) ui = INITIAL_UI;
    last = v;
    render();
  });

  port.onDisconnect.addListener(() => {
    root.replaceChildren(doc.createTextNode("Disconnected from the extension. Reopen the panel."));
  });
}

if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.runtime?.connect) {
  mountPanel(document, chrome.runtime.connect({ name: PANEL_PORT }));
}
