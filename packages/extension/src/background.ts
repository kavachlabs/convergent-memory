/** MV3 service worker: wires chrome APIs to the Controller. */

import { roomIdForUrl } from "./core";
import { CONFIG_KEY, Controller, type KV } from "./controller";
import { badgeText } from "./badge";
import { PANEL_PORT, type ContentMessage } from "./protocol";

function kv(area: chrome.storage.StorageArea): KV {
  return {
    get: async (k) => (await area.get(k))[k],
    set: (k, v) => area.set({ [k]: v }),
  };
}

const controller = new Controller({
  local: kv(chrome.storage.local),
  session: kv(chrome.storage.session),
  fetch: (url, init) =>
    fetch(url, { method: init.method ?? "GET", headers: init.headers, body: init.body, credentials: "omit" }),
  createSocket: (url) => new WebSocket(url) as unknown as import("./connection").SocketLike,
  roomIdForUrl,
});

// Toolbar badge: count of on-screen verified claims (no network, derived from the same view as the panel).
void chrome.action.setBadgeBackgroundColor({ color: "#2e7d5b" });
controller.subscribe((v) => void chrome.action.setBadgeText({ text: badgeText(v) }));

// MV3 workers are suspended; rebuild from storage on every start.
const ready = controller.loadConfig().then(async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id !== undefined) await controller.setActiveTab(tab.id);
});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

chrome.runtime.onMessage.addListener((msg: unknown, sender) => {
  const m = msg as Partial<ContentMessage> | null;
  // Only our own content scripts, only from real tabs, only the typed report shape.
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.tab.id === undefined) return;
  if (!m || m.type !== "page" || typeof m.url !== "string" || !Array.isArray(m.sections)) return;
  const sections = m.sections.filter((s): s is string => typeof s === "string");
  const tab = sender.tab;
  let url: string;
  try {
    const u = new URL(sender.url ?? m.url!); // trust the browser's view of the sender, and drop query/fragment
    url = u.origin + u.pathname;
  } catch {
    return;
  }
  void ready.then(() => controller.handlePage(tab.id!, url, sections, !!tab.active));
});

chrome.tabs.onActivated.addListener((info) => void ready.then(() => controller.setActiveTab(info.tabId)));
chrome.tabs.onRemoved.addListener((id) => void ready.then(() => controller.tabClosed(id)));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && CONFIG_KEY in changes) void controller.loadConfig();
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT || port.sender?.id !== chrome.runtime.id) return;
  let unsub: (() => void) | null = null;
  void ready.then(() => {
    unsub = controller.subscribe((v) => {
      try {
        port.postMessage(v);
      } catch {
        /* panel closed */
      }
    });
  });
  port.onMessage.addListener((m: unknown) => {
    if ((m as { type?: unknown })?.type === "open_options") void chrome.runtime.openOptionsPage();
  });
  port.onDisconnect.addListener(() => unsub?.());
});
