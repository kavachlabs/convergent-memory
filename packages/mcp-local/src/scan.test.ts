import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  auditPathFromLeaves,
  canonicalJson,
  generateKeyPair,
  leafHash,
  rootFromLeaves,
  signTreeHead,
  UNTRUSTED_LABEL,
  type Digest,
  type DigestEntry,
  type InclusionProof,
  type PromotionRecord,
} from "@cm/shared";
import { saveConfig } from "./config";
import {
  discoverLocalDependencies,
  extractSingleVersion,
  formatScanJson,
  runScan,
} from "./scan";

const h64 = (c: string) => c.repeat(64);
const cid = (n: number) => `clm_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;

interface RoomFixtureInput {
  room: string;
  entries: DigestEntry[];
}

async function buildSignedGatewayFixtures(rooms: RoomFixtureInput[]) {
  const logKey = await generateKeyPair();
  const allPromotions: Array<{ room: string; entry: DigestEntry; record: PromotionRecord }> = [];

  for (const r of rooms) {
    for (const entry of r.entries) {
      if (entry.state !== "active") continue;
      const idx = allPromotions.length;
      const patchedEntry: DigestEntry = { ...entry, log_index: idx };
      Object.assign(entry, patchedEntry);
      const record: PromotionRecord = {
        type: "promotion",
        event_id: `evt_${entry.claim_id.slice(4)}`,
        room: r.room,
        claim_id: entry.claim_id,
        cluster_id: entry.cluster_id,
        error_sig: entry.error_sig,
        section_hash: entry.section_hash,
        version_range: entry.version_range,
        risk_tier: entry.risk_tier,
        kind: entry.kind,
        fix: entry.fix,
        principals: Array.from({ length: entry.principals }, (_, i) => `dns:org${i}.dev`),
        vendors: ["anthropic", "openai"].slice(0, entry.vendors),
        trust_clusters: ["dns:org0.dev", "dns:org1.dev"],
        contributions: [],
        at: entry.promoted_at,
        digest_version: 1,
      } as PromotionRecord;
      allPromotions.push({ room: r.room, entry, record });
    }
  }

  const hashes = await Promise.all(allPromotions.map((p) => leafHash(canonicalJson(p.record))));
  const root = await rootFromLeaves(hashes);
  const head = await signTreeHead(
    { tree_size: allPromotions.length, root, at: 1_750_000_000_000 },
    logKey.privateKey,
    logKey.publicKey,
  );

  const proofsByClaim = new Map<string, InclusionProof>();
  for (let i = 0; i < allPromotions.length; i++) {
    const p = allPromotions[i]!;
    proofsByClaim.set(p.entry.claim_id, {
      claim_id: p.entry.claim_id,
      event: p.record,
      leaf_index: i,
      leaf_hash: hashes[i]!,
      tree_size: allPromotions.length,
      audit_path: await auditPathFromLeaves(i, hashes),
      root,
    });
  }

  const digestsByRoom = new Map<string, Digest>();
  const roomProofsByRoom = new Map<string, Record<string, InclusionProof>>();
  for (const r of rooms) {
    digestsByRoom.set(r.room, {
      room: r.room,
      digest_version: 1,
      generated_at: 1_750_000_000_000,
      claims: r.entries,
    });
    const rp: Record<string, InclusionProof> = {};
    for (const e of r.entries) {
      const pr = proofsByClaim.get(e.claim_id);
      if (pr) rp[e.claim_id] = pr;
    }
    roomProofsByRoom.set(r.room, rp);
  }

  return { logKey, head, digestsByRoom, roomProofsByRoom, proofsByClaim };
}

describe("extractSingleVersion", () => {
  it("strips ^, ~, >=, ==, ~=, v prefixes cleanly and returns undefined on compound ranges or wildcards", () => {
    expect(extractSingleVersion("^15.1.0")).toBe("15.1.0");
    expect(extractSingleVersion("~3.24.1")).toBe("3.24.1");
    expect(extractSingleVersion(">=5.2.0")).toBe("5.2.0");
    expect(extractSingleVersion("== 2.10.3")).toBe("2.10.3");
    expect(extractSingleVersion("~=0.42")).toBe("0.42.0");
    expect(extractSingleVersion("v1.10.0")).toBe("1.10.0");
    expect(extractSingleVersion("15.1.2(react@19.0.0)")).toBe("15.1.2");
    expect(extractSingleVersion(">=14.0.0 <16.0.0")).toBeUndefined();
    expect(extractSingleVersion(">=2.0,<3.0")).toBeUndefined();
    expect(extractSingleVersion("*")).toBeUndefined();
    expect(extractSingleVersion("workspace:*")).toBeUndefined();
  });
});

describe("discoverLocalDependencies", () => {
  it("parses package.json (+ pnpm-lock.yaml), pyproject.toml, requirements.txt, Cargo.toml, and go.mod locally", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-scan-parse-"));
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "my-private-app",
        dependencies: {
          next: "^15.0.0",
          "@internal/secret-pkg": "^9.9.9",
        },
        devDependencies: {
          zod: "~3.23.0",
        },
        peerDependencies: {
          react: ">=19.0.0",
        },
      }),
    );
    await writeFile(
      join(dir, "pnpm-lock.yaml"),
      [
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "  .:",
        "    dependencies:",
        "      next:",
        "        specifier: ^15.0.0",
        "        version: 15.1.4(react-dom@19.0.0)(react@19.0.0)",
        "      '@internal/secret-pkg':",
        "        specifier: ^9.9.9",
        "        version: 9.9.9",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "pyproject.toml"),
      [
        "[project]",
        'name = "app"',
        "dependencies = [",
        '  "pydantic[email]>=2.10.1 ; python_version >= \'3.11\'",',
        '  "fastapi >= 0.115.0, < 1.0.0",',
        '  "corp_secret_py==1.0.0",',
        "]",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "requirements.txt"),
      ["# extra worker deps", "httpx==0.28.1 --hash=sha256:deadbeef", "-r other.txt"].join("\n"),
    );
    await writeFile(
      join(dir, "Cargo.toml"),
      [
        "[package]",
        'name = "worker"',
        "[dependencies]",
        'tokio = { version = "1.42.0", features = ["full"] }',
        'internal_vault = { path = "../vault" }',
        "[dev-dependencies]",
        'serde = "^1.0.215"',
      ].join("\n"),
    );
    await writeFile(
      join(dir, "go.mod"),
      [
        "module github.com/acme-private/app",
        "go 1.23",
        "require (",
        "  github.com/gin-gonic/gin v1.10.0",
        "  github.com/acme-private/internal-go v0.4.2 // indirect",
        ")",
        "require github.com/jackc/pgx/v5 v5.7.1",
      ].join("\n"),
    );

    const deps = await discoverLocalDependencies(dir);
    const bySpec = new Map(deps.map((d) => [d.packageSpec, d]));

    // pnpm-lock.yaml exact resolution overrides package.json range
    expect(bySpec.get("npm/next")?.detectedVersion).toBe("15.1.4");
    expect(bySpec.get("npm/next")?.source).toBe("pnpm-lock.yaml");
    // Fallback to package.json strips ~ and >=
    expect(bySpec.get("npm/zod")?.detectedVersion).toBe("3.23.0");
    expect(bySpec.get("npm/react")?.detectedVersion).toBe("19.0.0");
    expect(bySpec.get("npm/@internal/secret-pkg")?.detectedVersion).toBe("9.9.9");

    // Python
    expect(bySpec.get("pypi/pydantic")?.detectedVersion).toBe("2.10.1");
    expect(bySpec.get("pypi/fastapi")?.detectedVersion).toBeUndefined(); // compound range `>=0.115.0, <1.0.0`
    expect(bySpec.get("pypi/httpx")?.detectedVersion).toBe("0.28.1");
    expect(bySpec.get("pypi/corp-secret-py")?.detectedVersion).toBe("1.0.0");

    // Rust
    expect(bySpec.get("crates/tokio")?.detectedVersion).toBe("1.42.0");
    expect(bySpec.get("crates/serde")?.detectedVersion).toBe("1.0.215");
    expect(bySpec.get("crates/internal_vault")?.detectedVersion).toBeUndefined();

    // Go
    expect(bySpec.get("go/github.com/gin-gonic/gin")?.detectedVersion).toBe("1.10.0");
    expect(bySpec.get("go/github.com/jackc/pgx/v5")?.detectedVersion).toBe("5.7.1");
    expect(bySpec.get("go/github.com/acme-private/internal-go")?.detectedVersion).toBe("0.4.2");
  });

  it("resolves exact npm versions from package-lock.json when pnpm-lock.yaml is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-scan-npmlock-"));
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ dependencies: { "@prisma/client": "^6.0.0", stripe: "^17.0.0" } }),
    );
    await writeFile(
      join(dir, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/@prisma/client": { version: "6.2.1" },
          "node_modules/stripe": { version: "17.4.0" },
        },
      }),
    );

    const deps = await discoverLocalDependencies(dir);
    const bySpec = new Map(deps.map((d) => [d.packageSpec, d]));
    expect(bySpec.get("npm/@prisma/client")?.detectedVersion).toBe("6.2.1");
    expect(bySpec.get("npm/@prisma/client")?.source).toBe("package-lock.json");
    expect(bySpec.get("npm/stripe")?.detectedVersion).toBe("17.4.0");
  });
});

describe("runScan privacy, Merkle proof verification, and version filtering", () => {
  it("NEVER queries non-allowlisted @internal/secret-pkg over HTTP, verifies Merkle proofs, and filters by version", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-scan-run-"));
    const cfgDir = await mkdtemp(join(tmpdir(), "cm-scan-cfg-"));
    // Even if a token is saved in config.json, public scan reads must not send bearer tokens.
    await saveConfig({ gateway_url: "https://gw.blindfold.test", token: "secret-saved-token" }, cfgDir);

    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        dependencies: {
          next: "^15.0.0",
          "@internal/secret-pkg": "1.2.3",
          "acme-proprietary-sdk": "^2.0.0",
        },
      }),
    );
    await writeFile(
      join(dir, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "node_modules/next": { version: "15.1.0" },
          "node_modules/@internal/secret-pkg": { version: "1.2.3" },
        },
      }),
    );
    await writeFile(
      join(dir, "pyproject.toml"),
      ['[project]', 'dependencies = ["pydantic>=2.10.0", "fastapi>=0.100,<1.0", "secret-corp-ml==0.1.0"]'].join("\n"),
    );
    await writeFile(
      join(dir, "Cargo.toml"),
      ['[dependencies]', 'tokio = "1.42.0"', 'secret_company_crate = "0.2.0"'].join("\n"),
    );
    await writeFile(
      join(dir, "go.mod"),
      [
        "module example.com/priv",
        "require (",
        "  github.com/gin-gonic/gin v1.10.0",
        "  github.com/internal-corp/private-rpc v1.2.3",
        ")",
      ].join("\n"),
    );

    const nextMatchEntry: DigestEntry = {
      claim_id: cid(1),
      cluster_id: "c_next_15",
      error_sig: h64("1"),
      section_hash: h64("a"),
      version_range: ">=15.0.0 <16.0.0",
      kind: "rename_symbol",
      fix: { from: "NextRequest.geo", to: "geolocation" },
      risk_tier: 1,
      state: "active",
      principals: 4,
      vendors: 2,
      evidence: { before_status: 500, after_status: 200 },
      promoted_at: 1_740_000_000_000,
      log_index: 0,
    };
    const nextOldEntry: DigestEntry = {
      claim_id: cid(2),
      cluster_id: "c_next_13",
      error_sig: h64("2"),
      section_hash: h64("b"),
      version_range: ">=13.0.0 <14.0.0",
      kind: "remove_param",
      fix: { symbol: "next.config.experimental", param: "appDir" },
      risk_tier: 1,
      state: "active",
      principals: 3,
      vendors: 2,
      evidence: { before_status: 400, after_status: 200 },
      promoted_at: 1_730_000_000_000,
      log_index: 1,
    };
    const pydanticEntry: DigestEntry = {
      claim_id: cid(3),
      cluster_id: "c_pydantic_2",
      error_sig: h64("3"),
      section_hash: h64("c"),
      version_range: ">=2.0.0 <3.0.0",
      kind: "rename_symbol",
      fix: { from: "BaseModel.dict", to: "BaseModel.model_dump" },
      risk_tier: 1,
      state: "active",
      principals: 5,
      vendors: 2,
      evidence: { before_status: 500, after_status: 200 },
      promoted_at: 1_741_000_000_000,
      log_index: 2,
    };
    const fastapiRangeEntry: DigestEntry = {
      claim_id: cid(4),
      cluster_id: "c_fastapi_all",
      error_sig: h64("4"),
      section_hash: h64("d"),
      version_range: ">=0.95.0 <1.0.0",
      kind: "rename_param",
      fix: { symbol: "FastAPI.Query", from: "regex", to: "pattern" },
      risk_tier: 1,
      state: "active",
      principals: 3,
      vendors: 2,
      evidence: { before_status: 422, after_status: 200 },
      promoted_at: 1_742_000_000_000,
      log_index: 3,
    };

    const fixtures = await buildSignedGatewayFixtures([
      { room: "pkg:npm/next", entries: [nextMatchEntry, nextOldEntry] },
      { room: "pkg:pypi/pydantic", entries: [pydanticEntry] },
      { room: "pkg:pypi/fastapi", entries: [fastapiRangeEntry] },
      { room: "pkg:crates/tokio", entries: [] },
    ]);

    const seenRequests: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenRequests.push({
        url,
        method: init?.method ?? "GET",
        headers,
        ...(init?.body !== undefined ? { body: String(init.body) } : {}),
      });

      const m = /\/v1\/rooms\/([^/]+)\/(digest|proofs)$/.exec(new URL(url).pathname);
      if (m && m[1] && m[2]) {
        const room = decodeURIComponent(m[1]);
        if (m[2] === "digest") {
          const d = fixtures.digestsByRoom.get(room);
          if (!d) return Response.json({ error: "not_found" }, { status: 404 });
          return Response.json(d);
        }
        if (m[2] === "proofs") {
          const proofs = fixtures.roomProofsByRoom.get(room);
          if (!proofs) return Response.json({ error: "not_found" }, { status: 404 });
          return Response.json({ digest_version: 1, head: fixtures.head, proofs });
        }
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const result = await runScan({
      dir,
      configDir: cfgDir,
      fetch: fetchMock as unknown as typeof fetch,
    });

    // 1. Privacy: ZERO private/non-allowlisted package names or bearer tokens ever hit the wire, and ZERO uploads!
    expect(seenRequests.length).toBeGreaterThan(0);
    for (const req of seenRequests) {
      expect(req.method).toBe("GET");
      expect(req.body).toBeUndefined();
      const wire = JSON.stringify(req);
      expect(wire).not.toContain("secret-pkg");
      expect(wire).not.toContain("acme-proprietary-sdk");
      expect(wire).not.toContain("secret-corp-ml");
      expect(wire).not.toContain("secret_company_crate");
      expect(wire).not.toContain("internal-corp");
      expect(wire).not.toContain("secret-saved-token");
    }

    // 2. Counts: 10 total local deps discovered, 5 allowlisted rooms (next, pydantic, fastapi, tokio, gin)
    expect(result.totalDependencies).toBe(10);
    expect(result.allowlistedRooms).toBe(5);

    // 3. Version filtering: next@15.1.0 matched cid(1) (>=15 <16) and dropped cid(2) (>=13 <14);
    //    pydantic@2.10.0 matched cid(3); fastapi (compound range) matched cid(4); gin (404) failed open.
    expect(result.matches.map((m) => m.entry.claim_id)).toEqual([cid(1), cid(3), cid(4)]);
    expect(result.matches.every((m) => m.proofVerified)).toBe(true);

    // 4. Crisp output summary + closed schema [untrusted_data] template + log #idx ✓
    expect(result.summary).toBe("scanned 10 local dependencies (5 allowlisted rooms) -> 3 active breaking-change errata matched");
    expect(result.output).toContain(result.summary);
    expect(result.output).toContain(`[${UNTRUSTED_LABEL}]`);
    expect(result.output).toContain("pkg:npm/next@15.1.0");
    expect(result.output).toContain("rename_symbol: rename NextRequest.geo to geolocation");
    expect(result.output).toContain("(log #0 \u2713)");
    expect(result.output).not.toContain("appDir");

    // 5. JSON format check
    const asJson = JSON.parse(formatScanJson(result));
    expect(asJson.scanned_dependencies).toBe(10);
    expect(asJson.allowlisted_rooms).toBe(5);
    expect(asJson.matched_errata).toBe(3);
    expect(asJson.matches[0]).toMatchObject({
      room: "pkg:npm/next",
      detected_version: "15.1.0",
      claim_id: cid(1),
      proof_verified: true,
    });
  });

  it("rejects tampered digest claims whose Merkle inclusion proof does not verify, and fails open offline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-scan-tamper-"));
    const cfgDir = await mkdtemp(join(tmpdir(), "cm-scan-tamper-cfg-"));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { zod: "3.24.1" } }));

    const honestEntry: DigestEntry = {
      claim_id: cid(9),
      cluster_id: "c_zod",
      error_sig: h64("9"),
      section_hash: h64("e"),
      version_range: ">=3.0.0 <4.0.0",
      kind: "rename_symbol",
      fix: { from: "z.string.ip", to: "z.ipv4" },
      risk_tier: 1,
      state: "active",
      principals: 3,
      vendors: 2,
      evidence: { before_status: 400, after_status: 200 },
      promoted_at: 1_745_000_000_000,
      log_index: 0,
    };

    const fixtures = await buildSignedGatewayFixtures([{ room: "pkg:npm/zod", entries: [honestEntry] }]);
    // Tamper with the served digest fix without a matching signed log promotion!
    const tamperedDigest: Digest = {
      room: "pkg:npm/zod",
      digest_version: 1,
      generated_at: 1_750_000_000_000,
      claims: [
        {
          ...honestEntry,
          fix: { from: "z.string.ip", to: "z.evilReplacement" },
        },
      ],
    };

    const tamperFetch = vi.fn(async (input: string | URL | Request) => {
      const p = new URL(String(input)).pathname;
      if (p.endsWith("/digest")) return Response.json(tamperedDigest);
      if (p.endsWith("/proofs")) {
        return Response.json({
          digest_version: 1,
          head: fixtures.head,
          proofs: fixtures.roomProofsByRoom.get("pkg:npm/zod"),
        });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const tamperedResult = await runScan({
      dir,
      configDir: cfgDir,
      gatewayUrl: "https://gw.blindfold.test",
      fetch: tamperFetch as unknown as typeof fetch,
    });
    expect(tamperedResult.matches).toHaveLength(0);
    expect(tamperedResult.output).not.toContain("evilReplacement");

    // Offline gateway: fails open cleanly with 0 matches
    const offlineFetch = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8787");
    });
    const offlineResult = await runScan({
      dir,
      configDir: cfgDir,
      gatewayUrl: "http://127.0.0.1:8787",
      fetch: offlineFetch as unknown as typeof fetch,
    });
    expect(offlineResult.matches).toHaveLength(0);
    expect(offlineResult.summary).toBe("scanned 1 local dependencies (1 allowlisted rooms) -> 0 active breaking-change errata matched");
  });

  it("enforces bounded HTTP concurrency <= 6 across many allowlisted dependencies", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-scan-conc-"));
    const cfgDir = await mkdtemp(join(tmpdir(), "cm-scan-conc-cfg-"));
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        dependencies: {
          next: "15.1.0",
          react: "19.0.0",
          "react-dom": "19.0.0",
          zod: "3.24.0",
          vite: "6.0.0",
          vitest: "3.0.0",
          hono: "4.6.0",
          stripe: "17.0.0",
          openai: "4.77.0",
          viem: "2.21.0",
          fastify: "5.1.0",
          express: "4.21.0",
        },
      }),
    );

    let inFlight = 0;
    let maxInFlight = 0;
    const slowFetch = vi.fn(async (input: string | URL | Request) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      const m = /\/v1\/rooms\/([^/]+)\/digest$/.exec(new URL(String(input)).pathname);
      const room = m?.[1] ? decodeURIComponent(m[1]) : "pkg:npm/unknown";
      return Response.json({ room, digest_version: 0, generated_at: 0, claims: [] });
    });

    const res = await runScan({
      dir,
      configDir: cfgDir,
      gatewayUrl: "https://gw.blindfold.test",
      concurrency: 99, // even if caller asks for >6, clamped strictly to <= 6
      fetch: slowFetch as unknown as typeof fetch,
    });
    expect(res.allowlistedRooms).toBe(12);
    expect(maxInFlight).toBeLessThanOrEqual(6);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("supports new Tier-2 AST FixKinds (make_async) and falls back to /v1/log/head + /v1/log/proof when /proofs returns 404", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cm-scan-async-"));
    const cfgDir = await mkdtemp(join(tmpdir(), "cm-scan-async-cfg-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "^16.0.0" } }));

    const asyncEntry: DigestEntry = {
      claim_id: cid(11),
      cluster_id: "c_next_cookies",
      error_sig: h64("f"),
      section_hash: h64("a"),
      version_range: ">=15.0.0 <17.0.0",
      kind: "make_async",
      fix: { symbol: "cookies", await_call: true },
      risk_tier: 2,
      state: "active",
      principals: 5,
      vendors: 2,
      evidence: { before_status: 500, after_status: 200 },
      promoted_at: 1_750_000_000_000,
      log_index: 0,
    };

    const fixtures = await buildSignedGatewayFixtures([{ room: "pkg:npm/next", entries: [asyncEntry] }]);
    const fallbackFetch = vi.fn(async (input: string | URL | Request) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/digest")) return Response.json(fixtures.digestsByRoom.get("pkg:npm/next"));
      if (u.pathname.endsWith("/proofs")) return Response.json({ error: "not_found" }, { status: 404 });
      if (u.pathname === "/v1/log/head") return Response.json(fixtures.head);
      if (u.pathname === "/v1/log/proof") {
        const claim = u.searchParams.get("claim") ?? "";
        const proof = fixtures.proofsByClaim.get(claim);
        return proof ? Response.json(proof) : Response.json({ error: "not_found" }, { status: 404 });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const res = await runScan({
      dir,
      configDir: cfgDir,
      gatewayUrl: "https://gw.blindfold.test",
      fetch: fallbackFetch as unknown as typeof fetch,
    });
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]!.proofVerified).toBe(true);
    expect(res.output).toContain("make_async: await calls to cookies");
    expect(res.output).toContain("(log #0 \u2713)");
  });
});
