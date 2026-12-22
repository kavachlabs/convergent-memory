import type { PanelView } from "./protocol";

/** Toolbar badge: number of verified (active) claims whose section is on screen; empty when none or not live. */
export function badgeText(v: PanelView): string {
  if (v.status !== "open" && v.status !== "backoff") return "";
  const n = v.claims.filter((c) => c.on_screen && c.state === "active").length;
  return n === 0 ? "" : n > 99 ? "99+" : String(n);
}
