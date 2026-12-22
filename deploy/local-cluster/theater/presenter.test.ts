// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const theaterHtml = readFileSync(join(import.meta.dirname, "index.html"), "utf8");
const scriptMatch = theaterHtml.match(/<script>([\s\S]*?)<\/script>/);
if (!scriptMatch) throw new Error("theater/index.html missing inline <script>");
const theaterScript = scriptMatch[1]!;

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public readonly url: string) {
    FakeEventSource.last = this;
  }
  emit(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
  close(): void {}
}

describe("theater presenter mode (F12)", () => {
  const fetchCalls: string[] = [];

  beforeEach(() => {
    fetchCalls.length = 0;
    FakeEventSource.last = null;
    document.open();
    document.write(theaterHtml.replace(/<script>[\s\S]*?<\/script>/, "").replace(/<link\b[^>]*>/g, ""));
    document.close();
    history.replaceState(null, "", "/?present=1");
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchCalls.push(url);
        return new Response("{}", { status: 200 });
      }),
    );
    // Execute theater's inline script against the happy-dom document.
    (0, eval)(theaterScript);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function emitHello(): void {
    FakeEventSource.last!.emit({
      type: "hello",
      room: "web:demo.rooms.local/quickstart",
      acts: [
        { n: 1, title: "Stage", blurb: "Act 1" },
        { n: 2, title: "Promote", blurb: "Act 2" },
        { n: 3, title: "Verify", blurb: "Act 3" },
      ],
      cast: [],
      fixes: [],
      journal: [],
      busy: false,
      snapshot: { metrics: null, digest: null, head: null, entries: [], reputation: {} },
    });
  }

  it("blurs #acts buttons on click and advances to the next unplayed act on Space even if an #acts button is focused", () => {
    emitHello();
    expect(document.documentElement.classList.contains("present")).toBe(true);

    const buttons = [...document.querySelectorAll<HTMLButtonElement>("#acts button")];
    expect(buttons.length).toBe(3);

    // Clicking Act 1 blurs the button and triggers /act/1.
    buttons[0]!.focus();
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0]!.click();
    expect(document.activeElement).not.toBe(buttons[0]);
    expect(fetchCalls).toEqual(["/act/1"]);

    // Server marks Act 1 started & done, which re-renders #acts.
    FakeEventSource.last!.emit({ type: "act", n: 1, title: "Stage", blurb: "Act 1" });
    FakeEventSource.last!.emit({ type: "act_done", n: 1 });

    // Even if the presenter focuses an #acts button (e.g. via Tab) and presses Space,
    // Space advances to the next unplayed act (/act/2) instead of replaying Act 1.
    const act1Btn = document.querySelectorAll<HTMLButtonElement>("#acts button")[0]!;
    act1Btn.focus();
    expect(document.activeElement).toBe(act1Btn);
    const ev = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    act1Btn.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(fetchCalls).toEqual(["/act/1", "/act/2"]);
  });

  it("preserves native Space behavior on non-#acts buttons and links", () => {
    emitHello();
    const other = document.createElement("button");
    other.type = "button";
    other.textContent = "Other";
    document.body.appendChild(other);
    other.focus();

    const ev = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    other.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(fetchCalls).toEqual([]);
  });

  it("renders reputation_run entries cleanly in the transparency log tape", () => {
    FakeEventSource.last!.emit({
      type: "hello",
      room: "web:demo.rooms.local/quickstart",
      acts: [{ n: 1, title: "Stage", blurb: "Act 1" }],
      cast: [],
      fixes: [],
      journal: [],
      busy: false,
      snapshot: {
        metrics: null,
        digest: null,
        head: null,
        reputation: {},
        entries: [
          {
            index: 1,
            leaf_hash: "a".repeat(64),
            appended_at: 1000,
            event: {
              type: "reputation_run",
              event_id: "evt_01TEST",
              edges_hash: "b".repeat(64),
              edge_count: 3,
              principal_count: 4,
              founders: ["dns:halden.example"],
              at: 1000,
            },
          },
        ],
      },
    });
    const tapeText = document.getElementById("tape")!.textContent ?? "";
    expect(tapeText).toContain("Reputation run: 4 orgs, 3 edges");
    expect(tapeText).not.toMatch(/undefined|NaN|Manual reputation change/);
  });
});
