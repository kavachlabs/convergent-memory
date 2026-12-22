/**
 * Renders the 6 Product Hunt gallery PNGs (1270x760), 6 video keyframes (1920x1080),
 * and the 90-second H.264 MP4 hero demo (`assets/hero-demo-90s.mp4`) using persistent
 * headless Google Chrome over CDP (native Node 22 WebSocket) + ffmpeg.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { renderGalleryHtml, renderVideoPlayerHtml } from "./templates.mjs";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UI_ROOT = resolve(PKG_ROOT, "../ui-tokens");
const GALLERY_DIR = join(PKG_ROOT, "assets/gallery");
const KEYFRAMES_DIR = join(PKG_ROOT, "assets/keyframes");
const VIDEO_PATH = join(PKG_ROOT, "assets/hero-demo-90s.mp4");

const GALLERY_IDS = [
  "01-split-screen-lift",
  "02-thirty-second-install",
  "03-blind-convergence",
  "04-poison-the-room",
  "05-self-retiring-workaround",
  "06-workerd-architecture",
];

const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const UI_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function readUi(pathname) {
  const rel = decodeURIComponent(pathname.slice("/ui/".length));
  if (!rel || rel.includes("..") || rel.includes("\\") || rel.startsWith("/")) return null;
  const type = UI_TYPES[extname(rel).toLowerCase()];
  if (!type) return null;
  const base = realpathSync(UI_ROOT);
  const full = realpathSync(resolve(base, rel));
  if (!full.startsWith(base + sep)) return null;
  return { body: readFileSync(full), type };
}

async function startAssetServer() {
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/ui/")) {
      const f = readUi(url.pathname);
      if (!f) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": f.type });
      res.end(f.body);
      return;
    }
    if (url.pathname.startsWith("/gallery/")) {
      const id = url.pathname.slice("/gallery/".length).replace(/\.html$/, "");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderGalleryHtml(id));
      return;
    }
    if (url.pathname === "/video.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderVideoPlayerHtml());
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  return { server: srv, baseUrl: `http://127.0.0.1:${port}` };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.events = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener("open", () => res());
      this.ws.addEventListener("error", (e) => rej(e));
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method && this.events.has(msg.method)) {
        const list = this.events.get(msg.method);
        for (const fn of list) fn(msg.params);
      }
    });
  }

  async connect() {
    await this.ready;
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitEvent(method) {
    return new Promise((res) => {
      const list = this.events.get(method) ?? [];
      const wrap = (p) => {
        const idx = list.indexOf(wrap);
        if (idx >= 0) list.splice(idx, 1);
        res(p);
      };
      list.push(wrap);
      this.events.set(method, list);
    });
  }

  close() {
    this.ws.close();
  }
}

async function launchChrome(userDataDir) {
  const proc = spawn(
    CHROME_BIN,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--remote-debugging-port=0",
      "--hide-scrollbars",
      "--disable-background-timer-throttling",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const wsUrl = await new Promise((resolveUrl, rejectUrl) => {
    let stderr = "";
    const timer = setTimeout(() => rejectUrl(new Error(`Chrome launch timeout: ${stderr}`)), 15_000);
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const port = new URL(wsUrl).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
  const client = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await client.connect();
  await client.send("Page.enable");
  await client.send("Runtime.enable");

  return { proc, client };
}

async function setViewport(client, width, height) {
  await client.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function gotoAndWait(client, url) {
  const loaded = client.waitEvent("Page.loadEventFired");
  await client.send("Page.navigate", { url });
  await loaded;
  await client.send("Runtime.evaluate", {
    expression: "document.fonts.ready.then(() => true)",
    awaitPromise: true,
  });
}

async function screenshotPng(client) {
  const { data } = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  return Buffer.from(data, "base64");
}

/**
 * Only re-capture when the DOM visual state actually updates at discrete ticks,
 * duplicating unchanged frames in memory before piping to ffmpeg at 10 fps -> 30 fps.
 * Keeps rendering fast (~10-20s) and exact to 90.00 seconds.
 */
function frameKey(t) {
  if (t < 10) return `s1:${t.toFixed(1)}`;
  if (t < 20) return `s2:${t < 12.2 ? 0 : t < 14.5 ? 1 : 2}:${t.toFixed(1)}`;
  if (t < 45) return `s3:${t < 26 ? 1 : t < 33 ? 2 : t < 37 ? 3 : 4}:${t.toFixed(1)}`;
  if (t < 65) return `s4:${t < 51 ? 1 : t < 58 ? 2 : 3}:${t.toFixed(1)}`;
  if (t < 80) return `s5:${t < 71 ? 0 : 1}:${t.toFixed(1)}`;
  return `s6:${t.toFixed(1)}`;
}

async function encodeVideoFromPipe(client, totalSeconds = 90, fps = 10) {
  const ff = spawn(
    "ffmpeg",
    [
      "-y",
      "-f", "image2pipe",
      "-vcodec", "png",
      "-framerate", String(fps),
      "-i", "-",
      "-r", "30",
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", "20",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      VIDEO_PATH,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  let ffErr = "";
  ff.stderr.on("data", (d) => { ffErr += d.toString(); });
  const ffDone = new Promise((res, rej) => {
    ff.once("exit", (code) => (code === 0 ? res() : rej(new Error(`ffmpeg exited ${code}: ${ffErr}`))));
  });

  const totalFrames = totalSeconds * fps; // 900 frames at 10 fps = exact 90.0s
  let lastKey = "";
  let lastBuf = null;
  for (let i = 0; i < totalFrames; i++) {
    const t = i / fps;
    const k = frameKey(t);
    if (k !== lastKey || !lastBuf) {
      await client.send("Runtime.evaluate", { expression: `window.renderAt(${t.toFixed(2)})` });
      lastBuf = await screenshotPng(client);
      lastKey = k;
    }
    if (!ff.stdin.write(lastBuf)) {
      await new Promise((r) => ff.stdin.once("drain", r));
    }
  }
  ff.stdin.end();
  await ffDone;
}

async function main() {
  if (!existsSync(CHROME_BIN)) throw new Error(`Chrome not found at ${CHROME_BIN}`);
  mkdirSync(GALLERY_DIR, { recursive: true });
  mkdirSync(KEYFRAMES_DIR, { recursive: true });

  const userDataDir = mkdtempSync(join(tmpdir(), "ph-demo-chrome-"));
  const { server, baseUrl } = await startAssetServer();
  const { proc, client } = await launchChrome(userDataDir);

  try {
    // 1. Render 6 gallery PNGs at 1270x760
    await setViewport(client, 1270, 760);
    for (const id of GALLERY_IDS) {
      await gotoAndWait(client, `${baseUrl}/gallery/${id}.html`);
      const buf = await screenshotPng(client);
      const outPath = join(GALLERY_DIR, `${id}.png`);
      writeFileSync(outPath, buf);
      console.log(`rendered gallery ${id}.png (${buf.length} bytes)`);
    }

    // 2. Render 6 keyframes + 90s MP4 at 1920x1080
    await setViewport(client, 1920, 1080);
    await gotoAndWait(client, `${baseUrl}/video.html`);

    const keyframes = [
      ["scene-01.png", 6.0],
      ["scene-02.png", 16.0],
      ["scene-03.png", 39.0],
      ["scene-04.png", 60.0],
      ["scene-05.png", 74.0],
      ["scene-06.png", 84.0],
    ];
    for (const [name, t] of keyframes) {
      await client.send("Runtime.evaluate", { expression: `window.renderAt(${t})` });
      const buf = await screenshotPng(client);
      writeFileSync(join(KEYFRAMES_DIR, name), buf);
      console.log(`rendered keyframe ${name} at t=${t}s`);
    }

    await encodeVideoFromPipe(client, 90, 10);
    console.log(`rendered video ${VIDEO_PATH}`);
  } finally {
    client.close();
    proc.kill("SIGKILL");
    server.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

await main();
