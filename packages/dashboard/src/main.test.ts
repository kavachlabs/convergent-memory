// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import indexHtmlRaw from "./index.html?raw";
import { mountDashboard, type DashboardController } from "./main";
import { mockSnapshot } from "./mock";
import { roomHref } from "./views";

const indexHtml = indexHtmlRaw.replace(/<script\b[^>]*><\/script>|<link\b[^>]*>/g, "");

const NOW = 1_800_000_000_000;

describe("dashboard DOM controller (F7, F8, F15)", () => {
  let ctl: DashboardController | null = null;

  beforeEach(() => {
    document.open();
    document.write(indexHtml);
    document.close();
    history.replaceState(null, "", "/");
  });

  afterEach(() => {
    ctl?.destroy();
    ctl = null;
  });

  it("F7: skips app.innerHTML replacement & .focus() when rendered HTML is unchanged, and restores focus by stable key when items shift", async () => {
    const m = mockSnapshot(NOW);
    const rA = m.rooms[0]!;
    const rB = m.rooms[1]!;
    let currentRooms = [rA, rB];
    let now = NOW;

    const fakeFetch = (async (url: string) => {
      const hit = currentRooms.find((r) => url.includes(encodeURIComponent(r.room)));
      return hit ? new Response(JSON.stringify(hit)) : new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    history.replaceState(null, "", `/?rooms=${encodeURIComponent(`${rA.room},${rB.room}`)}`);
    ctl = mountDashboard({ fetch: fakeFetch, pollMs: 0, now: () => now, storage: null });
    await ctl.refresh();

    const app = document.getElementById("app")!;
    const linksBefore = [...app.querySelectorAll<HTMLAnchorElement>("a.row-link")];
    expect(linksBefore.length).toBe(2);
    const linkB = linksBefore[1]!;
    expect(linkB.getAttribute("href")).toBe(roomHref(rB.room));
    linkB.focus();
    expect(document.activeElement).toBe(linkB);

    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    // Poll 2 with identical snapshot: DOM nodes are NOT replaced and .focus() is NOT called.
    await ctl.refresh();
    expect(document.getElementById("app")!.querySelectorAll("a.row-link")[1]).toBe(linkB);
    expect(focusSpy).not.toHaveBeenCalled();

    // Poll 3: Room A drops out -> Room B shifts from index 1 to index 0, focus stays on Room B!
    currentRooms = [rB];
    await ctl.refresh();
    const linksAfter = [...app.querySelectorAll<HTMLAnchorElement>("a.row-link")];
    expect(linksAfter.length).toBe(1);
    expect(linksAfter[0]!.getAttribute("href")).toBe(roomHref(rB.room));
    expect(document.activeElement).toBe(linksAfter[0]);
    focusSpy.mockRestore();
  });

  it("F8: capture-phase pointerleave on SVG child does not clear cursor; pointerleave on #chart-activity clears it; cursor stays anchored across 120-point ring shift", async () => {
    const m = mockSnapshot(NOW);
    let calls = 0;
    const fakeFetch = (async (url: string) => {
      if (url.endsWith("/v1/metrics")) {
        calls++;
        return new Response(
          JSON.stringify({
            ...m.gateway,
            counters: { ...m.gateway.counters, digest_requests: m.gateway.counters.digest_requests! + calls * 10 },
          }),
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const memStore = new Map<string, string>([["cm.dashboard.metrics_token", "t".repeat(40)]]);
    const storage = {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => void memStore.set(k, v),
      removeItem: (k: string) => void memStore.delete(k),
    };

    let now = NOW;
    history.replaceState(null, "", "/#/metrics");
    ctl = mountDashboard({ fetch: fakeFetch, pollMs: 0, now: () => now, storage });
    // Populate 121 polls -> 120 points in the ring.
    for (let k = 0; k <= 120; k++) {
      now += 5000;
      await ctl.refresh();
    }

    const fig = document.getElementById("chart-activity")!;
    expect(fig).not.toBeNull();
    const svg = fig.querySelector("svg")!;
    expect(svg.dataset.n).toBe("120");
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({ left: 0, width: 640, top: 0, right: 640, bottom: 220, height: 220, x: 0, y: 0, toJSON: () => ({}) });
    const poly = svg.querySelector("polyline")!;
    poly.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 290 }));
    expect(document.getElementById("chart-activity")!.querySelector(".xhair")).not.toBeNull();

    // Capture-phase pointerleave on an SVG child must NOT clear the crosshair!
    const childNow = document.getElementById("chart-activity")!.querySelector("polyline")!;
    childNow.dispatchEvent(new Event("pointerleave", { bubbles: false }));
    expect(document.getElementById("chart-activity")!.querySelector(".xhair")).not.toBeNull();

    // Capture-phase pointerleave on #chart-activity itself clears the crosshair.
    document.getElementById("chart-activity")!.dispatchEvent(new Event("pointerleave", { bubbles: false }));
    expect(document.getElementById("chart-activity")!.querySelector(".xhair")).toBeNull();

    // Keyboard select point 10 (out of 120), then poll once more so point 0 drops off and point 10 becomes index 9.
    document.getElementById("chart-activity")!.focus();
    document.getElementById("chart-activity")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    for (let s = 0; s < 10; s++) {
      document.getElementById("chart-activity")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    }
    const readoutBefore = document.querySelector("#chart-activity .chart-readout")!.textContent!;
    expect(readoutBefore).toContain("(point 11 of 120):");
    const timePrefix = readoutBefore.split(" ")[0]!;

    now += 5000;
    await ctl.refresh();
    const readoutAfter = document.querySelector("#chart-activity .chart-readout")!.textContent!;
    expect(readoutAfter).toContain(`${timePrefix} (point 10 of 120):`);
  });

  it("F15: #/room/... activates the Rooms nav link", async () => {
    const m = mockSnapshot(NOW);
    const rA = m.rooms[0]!;
    const fakeFetch = (async () => new Response(JSON.stringify(rA))) as unknown as typeof fetch;

    history.replaceState(null, "", `/?rooms=${encodeURIComponent(rA.room)}${roomHref(rA.room)}`);
    ctl = mountDashboard({ fetch: fakeFetch, pollMs: 0, now: () => NOW, storage: null });
    await ctl.refresh();

    const navLinks = [...document.querySelectorAll<HTMLAnchorElement>(".nav a")];
    const roomsLink = navLinks.find((a) => a.getAttribute("href") === "#/")!;
    expect(roomsLink.classList.contains("on")).toBe(true);
    expect(roomsLink.getAttribute("aria-current")).toBe("page");
    expect(navLinks.filter((a) => a.classList.contains("on")).length).toBe(1);
  });
});
