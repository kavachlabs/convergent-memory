/** Extension-internal messages (content script -> service worker, service worker <-> side panel port). */

import type { PresenceState } from "@cm/shared";

export const PANEL_PORT = "cm-panel";

/** content script -> service worker (chrome.runtime.sendMessage). Hashes only: no page text leaves the tab. */
export interface PageReport {
  type: "page";
  url: string;
  /** section_hash values of sections currently visible in the viewport. */
  sections: string[];
}
export type ContentMessage = PageReport;

export type ConnStatus = "idle" | "connecting" | "open" | "backoff" | "unauthorized" | "unconfigured";

export interface ViewClaim {
  claim_id: string;
  /** Closed-template description built from typed fields. */
  summary: string;
  kind: string;
  state: "active" | "contested" | "stale_reverify" | "retired";
  principals: number;
  vendors: number;
  version_range: string;
  /** True when its section is currently on screen. */
  on_screen: boolean;
  log_index: number;
  /** Absolute http(s) URLs on the gateway; null if no gateway configured. */
  log_entry_url: string | null;
  log_proof_url: string | null;
}

export interface PanelView {
  type: "view";
  room: string | null;
  status: ConnStatus;
  people: number;
  agents: number;
  /** Promoted claims in the room (digest size, plus claims whose state changed since). */
  total_claims: number;
  digest_version: number;
  claims: ViewClaim[];
  error: string | null;
}

/** panel -> service worker */
export type PanelMessage = { type: "hello" } | { type: "open_options" };
export type { PresenceState };
