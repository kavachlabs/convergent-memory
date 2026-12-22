import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { RoomDO } from "../src/room/RoomDO";

describe("server bundle smoke test", () => {
  it("gateway answers /v1/healthz", async () => {
    const res = await exports.default.fetch("https://rooms.test/v1/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("binds all three Durable Object classes with SQLite storage", async () => {
    expect(env.ADAPTER).toBe("cloudflare");
    const room = env.ROOM.get(env.ROOM.idFromName("web:docs.example.com/quickstart"));
    await runInDurableObject(room, (instance, state) => {
      expect(instance).toBeInstanceOf(RoomDO);
      expect(state.storage.sql.exec("SELECT 1 AS one").one()).toEqual({ one: 1 });
    });
    expect(env.PRINCIPAL.idFromName("principal:gh:acme")).toBeTruthy();
    expect(env.LOG.idFromName("log:0")).toBeTruthy();
  });
});
