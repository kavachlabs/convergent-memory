import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Core } from "./core";

export const DEFAULT_GATEWAY_URL = "http://localhost:8787";

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ROOMS_CONFIG_DIR || join(homedir(), ".config", "rooms");
}

export interface StoredConfig {
  gateway_url: string;
  /** Agent token minted by the org against our public key. Harness/vendor live inside it. */
  token?: string;
  /** Pinned transparency-log public key (base64url Ed25519). Absent: trust-on-first-use, then persisted here. */
  log_key?: string;
}
export interface KeyPair {
  publicKey: string;
  privateKey: string;
}

export async function writeSecret(path: string, data: string): Promise<void> {
  const tmp = path + ".tmp";
  await writeFile(tmp, data, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

/** Load the agent keypair, generating it (0600) on first run. */
export async function loadOrCreateKey(core: Pick<Core, "generateKeyPair">, dir = configDir()): Promise<KeyPair> {
  await ensureDir(dir);
  const path = join(dir, "agent.key.json");
  const existing = await readJson<KeyPair>(path);
  if (existing?.publicKey && existing.privateKey) {
    await chmod(path, 0o600);
    return existing;
  }
  const kp = await core.generateKeyPair();
  const pair: KeyPair = { publicKey: kp.publicKey, privateKey: kp.privateKey };
  await writeSecret(path, JSON.stringify(pair) + "\n");
  return pair;
}

/** Config file merged with env overrides (ROOMS_GATEWAY_URL, ROOMS_TOKEN). */
export async function loadConfig(dir = configDir(), env: NodeJS.ProcessEnv = process.env): Promise<StoredConfig> {
  const f = (await readJson<Partial<StoredConfig>>(join(dir, "config.json"))) ?? {};
  const token = env.ROOMS_TOKEN || f.token;
  const logKey = env.ROOMS_LOG_KEY || f.log_key;
  return {
    ...(logKey ? { log_key: logKey } : {}),
    gateway_url: (env.ROOMS_GATEWAY_URL || f.gateway_url || DEFAULT_GATEWAY_URL).replace(/\/+$/, ""),
    ...(token ? { token } : {}),
  };
}

export async function saveConfig(patch: Partial<StoredConfig>, dir = configDir()): Promise<StoredConfig> {
  await ensureDir(dir);
  const cur = (await readJson<Partial<StoredConfig>>(join(dir, "config.json"))) ?? {};
  const next = { gateway_url: DEFAULT_GATEWAY_URL, ...cur, ...patch } as StoredConfig;
  await writeSecret(join(dir, "config.json"), JSON.stringify(next, null, 2) + "\n");
  return next;
}
