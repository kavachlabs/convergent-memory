import { CONFIG_KEY } from "./controller";
import { testGateway } from "./gatewayTest";
import { normalizeGateway } from "./roomState";

export interface OptionsChrome {
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(key: string): Promise<void>;
    };
  };
  permissions: {
    request(opts: { origins: string[] }): Promise<boolean>;
    remove?(opts: { origins: string[] }): Promise<boolean>;
  };
}

type FetchFn = (url: string, init: { method: "GET"; credentials: "omit"; cache: "no-store" }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

function originPattern(raw: string | undefined): string | null {
  const normalized = normalizeGateway(raw);
  if (!normalized) return null;
  return new URL(normalized).origin + "/*";
}

export function initOptions(doc: Document, chromeApi: OptionsChrome, fetchFn: FetchFn = fetch): Promise<void> {
  const $ = <T extends HTMLElement>(id: string) => doc.getElementById(id) as T;
  const msg = $("msg");

  function say(text: string, tone: "ok" | "bad" | "" = ""): void {
    msg.textContent = text;
    msg.dataset.tone = tone;
  }

  async function load(): Promise<void> {
    try {
      const raw = (await chromeApi.storage.local.get(CONFIG_KEY))[CONFIG_KEY] as
        | { gatewayUrl?: string; token?: string }
        | undefined;
      $<HTMLInputElement>("gateway").value = raw?.gatewayUrl ?? "";
      $<HTMLInputElement>("token").value = raw?.token ?? "";
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : "Could not load settings";
      say(`✗ ${detail}`, "bad");
    }
  }

  $("form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    void (async () => {
      try {
        const gatewayUrl = normalizeGateway($<HTMLInputElement>("gateway").value);
        const token = $<HTMLInputElement>("token").value.trim();
        if (!gatewayUrl) return say("✗ Gateway URL must be https (or http on localhost or 127.0.0.1).", "bad");
        if (!token) return say("✗ Paste an agent token.", "bad");
        const prevRaw = (await chromeApi.storage.local.get(CONFIG_KEY))[CONFIG_KEY] as
          | { gatewayUrl?: string }
          | undefined;
        const prevOrigin = originPattern(prevRaw?.gatewayUrl);
        const nextOrigin = originPattern(gatewayUrl)!;
        // WebSocket needs no host permission; the digest fetch does (CORS-free access to the gateway origin).
        const granted = await chromeApi.permissions.request({ origins: [nextOrigin] });
        if (!granted) return say("✗ Permission to contact the gateway was denied.", "bad");
        await chromeApi.storage.local.set({ [CONFIG_KEY]: { gatewayUrl, token } });
        if (prevOrigin && prevOrigin !== nextOrigin) {
          try {
            await chromeApi.permissions.remove?.({ origins: [prevOrigin] });
          } catch {
            /* best-effort cleanup of old origin permission */
          }
        }
        say("Saved.", "ok");
      } catch (err) {
        const detail = err instanceof Error && err.message ? err.message : "Permission or storage error";
        say(`✗ ${detail}`, "bad");
      }
    })();
  });

  $("clear").addEventListener("click", () => {
    void (async () => {
      try {
        const prevRaw = (await chromeApi.storage.local.get(CONFIG_KEY))[CONFIG_KEY] as
          | { gatewayUrl?: string }
          | undefined;
        const prevOrigin = originPattern(prevRaw?.gatewayUrl);
        await chromeApi.storage.local.remove(CONFIG_KEY);
        if (prevOrigin) {
          try {
            await chromeApi.permissions.remove?.({ origins: [prevOrigin] });
          } catch {
            /* best-effort cleanup of old origin permission */
          }
        }
        await load();
        say("Cleared.", "ok");
      } catch (err) {
        const detail = err instanceof Error && err.message ? err.message : "Storage error";
        say(`✗ ${detail}`, "bad");
      }
    })();
  });

  $("toggle-token").addEventListener("click", () => {
    const input = $<HTMLInputElement>("token");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("toggle-token").textContent = show ? "Hide" : "Show";
    $("toggle-token").setAttribute("aria-pressed", String(show));
  });

  // The only network request this page makes: GET <gateway>/v1/healthz to the URL the user typed.
  $("test").addEventListener("click", () => {
    void (async () => {
      try {
        const base = normalizeGateway($<HTMLInputElement>("gateway").value);
        if (!base) return say("✗ Gateway URL must be https (or http on localhost or 127.0.0.1).", "bad");
        say("Testing…");
        const granted = await chromeApi.permissions.request({ origins: [new URL(base).origin + "/*"] });
        if (!granted) return say("✗ Permission to contact the gateway was denied.", "bad");
        const r = await testGateway(base, (url, init) => fetchFn(url, init));
        say(`${r.ok ? "✓" : "✗"} ${r.message}`, r.ok ? "ok" : "bad");
      } catch (err) {
        const detail = err instanceof Error && err.message ? err.message : "Permission or network error";
        say(`✗ ${detail}`, "bad");
      }
    })();
  });

  return load();
}

if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.storage?.local) {
  void initOptions(document, chrome as unknown as OptionsChrome);
}
