import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ALLOWLIST_VERSION,
  buildSignedClaim,
  checkNoSecrets,
  createGatewayClient,
  evidenceFromExitCodes,
  isRoomAllowed,
  normalizeError,
  renderClaimsDetailed,
  type FetchLike,
} from "@cm/client-core";
import {
  AGENT_TOKEN_RE,
  auditPathFromLeaves,
  candidatesCommitment,
  canonicalClaimJson,
  canonicalFix,
  canonicalFixJson,
  canonicalJson,
  checkFixForRoom,
  clusterKey,
  FIX_KINDS,
  generateKeyPair,
  isSuccessfulEvidence,
  K,
  leafHash,
  MIN_TRUST_CLUSTERS,
  MIN_VENDORS,
  parseStageRequest,
  PKCS8_PRIVKEY_RE,
  promotionMatchesDigestEntry,
  RISK_TIER,
  rootFromLeaves,
  sha256Hex,
  signAgentToken,
  signTreeHead,
  singletonCluster,
  toBase64Url,
  TOKEN_TTL_MS,
  verifyAgentToken,
  verifyClaimSignature,
  verifyInclusionProof,
  verifyTreeHead,
  WRITE_FLUSH_INTERVAL_MS,
  type Contribution,
  type DigestEntry,
  type Ed25519KeyPair,
  type FixKind,
  type InclusionProof,
  type PromotionRecord,
  type TreeHead,
} from "@cm/shared";
import { applyDigestEntry, materializeStarter, withTempWorkspace } from "./applier";
import { selectTasks } from "./runner";
import { deterministicUlid } from "./tasks";
import type { LiftTask } from "./types";

export interface BootstrapPrincipalSpec {
  org: string;
  vendor: string;
  harness: string;
}

export const BOOTSTRAP_PRINCIPALS: readonly BootstrapPrincipalSpec[] = Object.freeze([
  { org: "dns:bootstrap-anthropic.convergentmemory.dev", vendor: "anthropic", harness: "claude-code" },
  { org: "dns:bootstrap-openai.convergentmemory.dev", vendor: "openai", harness: "codex" },
  { org: "dns:bootstrap-google.convergentmemory.dev", vendor: "google", harness: "gemini-cli" },
  { org: "dns:bootstrap-xai.convergentmemory.dev", vendor: "xai", harness: "cursor" },
  { org: "dns:bootstrap-meta.convergentmemory.dev", vendor: "meta", harness: "opencode" },
]);

export const SEED_PROMOTED_EPOCH_MS = 1_780_000_000_000;

export interface SeedManifestItem {
  task_id: string;
  room: string;
  error_sig: string;
  kind: FixKind;
  fix: DigestEntry["fix"];
  digest_entry: DigestEntry;
}

export interface SeedManifest {
  schema_version: 1;
  allowlist_version: number;
  task_count: number;
  room_count: number;
  total_signed_claims_verified: number;
  bootstrap_principals: readonly BootstrapPrincipalSpec[];
  fix_kind_counts: Record<FixKind, number>;
  entries: SeedManifestItem[];
}

export interface SeedVerificationResult {
  manifest: SeedManifest;
  treeHead: TreeHead;
  leafHashes: string[];
  promotions: PromotionRecord[];
  proofs: InclusionProof[];
}

export interface VerifySeedOptions {
  taskIds?: readonly string[];
  keysDir?: string;
  emitBundlePath?: string;
  concurrency?: number;
}

interface PrincipalKeyMaterial {
  spec: BootstrapPrincipalSpec;
  orgKeys: Ed25519KeyPair;
  agentKeys: Ed25519KeyPair;
  token: string;
}

function loadOrCreateKeyPair(filePath: string): Promise<Ed25519KeyPair> | Ed25519KeyPair {
  if (existsSync(filePath)) {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Ed25519KeyPair;
    if (typeof raw.publicKey === "string" && typeof raw.privateKey === "string") {
      return raw;
    }
  }
  return generateKeyPair().then((kp) => {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(kp, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort chmod on non-POSIX filesystems.
    }
    return kp;
  });
}

async function prepareBootstrapPrincipals(keysDir?: string): Promise<{
  logKeys: Ed25519KeyPair;
  principals: PrincipalKeyMaterial[];
}> {
  const now = Date.now();
  const logKeys = keysDir ? await loadOrCreateKeyPair(join(keysDir, "log.key.json")) : await generateKeyPair();
  const principals: PrincipalKeyMaterial[] = [];

  for (const spec of BOOTSTRAP_PRINCIPALS) {
    const slug = spec.vendor;
    const orgKeys = keysDir
      ? await loadOrCreateKeyPair(join(keysDir, `${slug}.org.key.json`))
      : await generateKeyPair();
    const agentKeys = keysDir
      ? await loadOrCreateKeyPair(join(keysDir, `${slug}.agent.key.json`))
      : await generateKeyPair();

    const payload = {
      v: 1 as const,
      org: spec.org,
      agent_key: agentKeys.publicKey,
      harness: spec.harness,
      vendor: spec.vendor,
      iat: now,
      exp: now + TOKEN_TTL_MS,
    };
    const token = await signAgentToken(payload, orgKeys.privateKey);
    const verifiedToken = await verifyAgentToken(token, orgKeys.publicKey, now);
    if (!verifiedToken || verifiedToken.org !== spec.org || verifiedToken.agent_key !== agentKeys.publicKey) {
      throw new Error(`Failed to mint/verify bootstrap agent token for ${spec.org}`);
    }
    principals.push({ spec, orgKeys, agentKeys, token });
  }

  return { logKeys, principals };
}

interface VerifiedTaskExecution {
  task: LiftTask;
  index: number;
  capturedStderr: string;
  error_norm: string;
  error_sig: string;
  section_hash: string;
  beforeExitCode: number;
  afterExitCode: number;
}

async function executeTaskBeforeAfterVerifier(task: LiftTask, index: number): Promise<VerifiedTaskExecution> {
  if (!isRoomAllowed(task.room)) {
    throw new Error(`Room is not allowlisted for ${task.id}: ${task.room}`);
  }
  const bound = checkFixForRoom(task.kind, task.fix, task.room);
  if (!bound.ok) {
    throw new Error(`checkFixForRoom rejected ${task.id}: ${bound.error.code} (${bound.error.message})`);
  }

  return withTempWorkspace(`cm-seed-verify-${task.id}-`, async (workDir) => {
    materializeStarter(task, workDir);

    const before = await task.verify(workDir);
    if (before.passed || before.exitCode === 0 || before.status < 400) {
      throw new Error(`Seed verification failed: ${task.id} passed unpatched (${before.exitCode}/${before.status})`);
    }
    const capturedStderr = (before.stderr || before.output).trim();
    if (!capturedStderr) {
      throw new Error(`Seed verification failed: ${task.id} emitted empty runtime stderr`);
    }

    const norm = await normalizeError(capturedStderr);
    const section_hash = await sha256Hex(task.docUrl);
    const draftEntry = {
      claim_id: `clm_${deterministicUlid(index + 1, "01JCMSEED0")}`,
      cluster_id: `cls_${deterministicUlid(index + 1, "01JCMCLUST")}`,
      error_sig: norm.error_sig,
      section_hash,
      version_range: task.versionRange,
      kind: task.kind,
      fix: canonicalFix(task.kind, task.fix),
      risk_tier: RISK_TIER[task.kind],
      state: "active" as const,
      principals: K[RISK_TIER[task.kind]],
      vendors: K[RISK_TIER[task.kind]],
      evidence: evidenceFromExitCodes(before.exitCode, 0),
      ...(task.sourceRef ? { source_ref: task.sourceRef } : {}),
      promoted_at: SEED_PROMOTED_EPOCH_MS + index * 1000,
      log_index: index,
    } as DigestEntry;

    applyDigestEntry(workDir, draftEntry);

    const after = await task.verify(workDir);
    if (!after.passed || after.exitCode !== 0 || after.status >= 400) {
      throw new Error(`Seed verification failed: ${task.id} failed after applying typed fix: ${after.output}`);
    }

    return {
      task,
      index,
      capturedStderr,
      error_norm: norm.error_norm,
      error_sig: norm.error_sig,
      section_hash,
      beforeExitCode: before.exitCode,
      afterExitCode: after.exitCode,
    };
  });
}

/**
 * Guard against any private key, bearer token, signature, or unredacted `error_norm` ever
 * leaking into a public seed manifest bundle.
 */
export function assertPublicManifestHasZeroSecrets(
  manifest: SeedManifest,
  ephemeralPrivateKeys: readonly string[] = [],
): void {
  const jsonText = JSON.stringify(manifest);
  for (const priv of ephemeralPrivateKeys) {
    if (priv && jsonText.includes(priv)) {
      throw new Error("SECURITY VIOLATION: ephemeral private key detected in seed manifest");
    }
  }
  if (/"(?:privateKey|private_key|agentPrivateKey|orgPrivateKey|token|sig|error_norm)"\s*:/.test(jsonText)) {
    throw new Error("SECURITY VIOLATION: forbidden private/auth field detected in seed manifest");
  }
  for (const item of manifest.entries) {
    const entryCheck = checkNoSecrets(item.digest_entry);
    if (!entryCheck.ok) {
      throw new Error(
        `SECURITY VIOLATION: checkNoSecrets rejected digest_entry for ${item.task_id}: ${entryCheck.error.message}`,
      );
    }
  }
  const knownTaskIds = new Set(selectTasks().map((t) => t.id));
  const sanitizedForEntropyScan = {
    ...manifest,
    entries: manifest.entries.map((e) => ({
      ...e,
      task_id: knownTaskIds.has(e.task_id) ? "known_task_id" : e.task_id,
    })),
  };
  const secretCheck = checkNoSecrets(sanitizedForEntropyScan);
  if (!secretCheck.ok) {
    throw new Error(`SECURITY VIOLATION: checkNoSecrets rejected seed manifest: ${secretCheck.error.message}`);
  }
  // Scan all string values for raw 64-char base64url PKCS#8 keys or encoded agent tokens.
  const scanValues = (v: unknown): void => {
    if (typeof v === "string") {
      if (AGENT_TOKEN_RE.test(v)) {
        throw new Error("SECURITY VIOLATION: agent token detected in seed manifest");
      }
      // Note: 64-char lowercase hex hashes (`error_sig`, `section_hash`) match PKCS8_PRIVKEY_RE only if hex,
      // so skip valid 64-char lowercase hex strings and reject any non-hex 64-char base64url PKCS#8 string.
      if (PKCS8_PRIVKEY_RE.test(v) && !/^[0-9a-f]{64}$/.test(v)) {
        throw new Error("SECURITY VIOLATION: 64-char base64url PKCS#8 key candidate detected in seed manifest");
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) scanValues(item);
      return;
    }
    if (v !== null && typeof v === "object") {
      for (const val of Object.values(v as Record<string, unknown>)) scanValues(val);
    }
  };
  scanValues(manifest);
}

/**
 * Execute all selected tasks' real before/after child-process verifiers, sign K=3 / K=5 claims
 * across the 5 bootstrap harness principals, construct and verify the full RFC 6962 Merkle
 * transparency log, and optionally emit a deterministic public `seed-manifest.json` bundle.
 */
export async function verifyAndBuildSeedBundle(opts: VerifySeedOptions = {}): Promise<SeedVerificationResult> {
  const tasks = selectTasks(opts.taskIds);
  const { logKeys, principals } = await prepareBootstrapPrincipals(opts.keysDir);
  const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? 6));

  const verifiedExecs = new Array<VerifiedTaskExecution>(tasks.length);
  let cursor = 0;
  async function runWorker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= tasks.length) return;
      verifiedExecs[i] = await executeTaskBeforeAfterVerifier(tasks[i]!, i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => runWorker()));

  const roomDigestVersions = new Map<string, number>();
  const promotions: PromotionRecord[] = [];
  const entries: SeedManifestItem[] = [];
  const fixKindCounts: Record<FixKind, number> = {
    rename_param: 0,
    remove_param: 0,
    add_header: 0,
    rename_import: 0,
    move_import: 0,
    rename_symbol: 0,
    change_default: 0,
    min_version: 0,
    config_key: 0,
    make_async: 0,
    replace_chain: 0,
    move_response_field: 0,
  };
  let totalSignedClaimsVerified = 0;

  for (let i = 0; i < verifiedExecs.length; i++) {
    const ex = verifiedExecs[i]!;
    const { task } = ex;
    const tier = RISK_TIER[task.kind];
    const requiredK = K[tier];
    if (!Number.isInteger(requiredK) || requiredK > principals.length) {
      throw new Error(`Insufficient bootstrap principals (${principals.length}) for tier ${tier} (K=${requiredK})`);
    }

    const evidence = evidenceFromExitCodes(ex.beforeExitCode, ex.afterExitCode);
    if (!isSuccessfulEvidence(evidence)) {
      throw new Error(`Unsuccessful evidence for ${task.id}: ${JSON.stringify(evidence)}`);
    }

    const chosenPrincipals = principals.slice(0, requiredK);
    const canonFix = canonicalFix(task.kind, task.fix);
    const expectedClusterKey = clusterKey({ error_sig: ex.error_sig, kind: task.kind, fix: canonFix } as Pick<
      import("@cm/shared").Claim,
      "error_sig" | "kind" | "fix"
    >);
    const contributions: Contribution[] = [];

    for (let pIdx = 0; pIdx < chosenPrincipals.length; pIdx++) {
      const p = chosenPrincipals[pIdx]!;
      const stagedClaimId = `clm_${deterministicUlid(i * 8 + pIdx + 1, "01JCMSTAGE")}`;
      const signed = await buildSignedClaim(
        {
          claim_id: stagedClaimId,
          room: task.room,
          section_hash: ex.section_hash,
          version_range: task.versionRange,
          error: { error_norm: ex.error_norm, error_sig: ex.error_sig },
          kind: task.kind,
          fix: canonFix,
          evidence,
          ...(task.sourceRef ? { source_ref: task.sourceRef } : {}),
        },
        p.agentKeys.privateKey,
      );
      if (!signed.ok) {
        throw new Error(`buildSignedClaim failed for ${task.id} (${p.spec.org}): ${signed.error.message}`);
      }

      const stageParsed = parseStageRequest({ claim: signed.value.claim, sig: signed.value.sig }, { room: task.room });
      if (!stageParsed.ok) {
        throw new Error(`parseStageRequest failed for ${task.id}: ${stageParsed.error.message}`);
      }

      const sigValid = await verifyClaimSignature(signed.value.claim, signed.value.sig, p.agentKeys.publicKey);
      if (!sigValid) {
        throw new Error(`verifyClaimSignature failed for ${task.id} (${p.spec.org})`);
      }

      const ck = clusterKey(signed.value.claim);
      if (ck !== expectedClusterKey) {
        throw new Error(`Cluster key mismatch across bootstrap principals on ${task.id}`);
      }

      const claimHash = await sha256Hex(canonicalClaimJson(signed.value.claim));
      contributions.push({
        org: p.spec.org,
        vendor: p.spec.vendor,
        harness: p.spec.harness,
        agent_key: p.agentKeys.publicKey,
        staged_claim_id: signed.value.claim.claim_id,
        sig: signed.value.sig,
        claim_hash: claimHash,
      });
      totalSignedClaimsVerified++;
    }

    contributions.sort((a, b) => a.org.localeCompare(b.org));
    const sortedOrgs = [...new Set(contributions.map((c) => c.org))].sort();
    const sortedVendors = [...new Set(contributions.map((c) => c.vendor))].sort();
    const sortedClusters = [...new Set(sortedOrgs.map((o) => singletonCluster(o)))].sort();

    if (
      sortedOrgs.length < requiredK ||
      sortedVendors.length < MIN_VENDORS ||
      sortedClusters.length < MIN_TRUST_CLUSTERS
    ) {
      throw new Error(`Convergence diversity gate failed for ${task.id}`);
    }

    const nextDigestVersion = (roomDigestVersions.get(task.room) ?? 0) + 1;
    roomDigestVersions.set(task.room, nextDigestVersion);

    const promotedClaimId = `clm_${deterministicUlid(i + 1, "01JCMSEED0")}`;
    const clusterId = `cls_${deterministicUlid(i + 1, "01JCMCLUST")}`;
    const promotedAt = SEED_PROMOTED_EPOCH_MS + i * 1000;
    const salt = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const commitment = await candidatesCommitment(salt, []);

    const promotionRecord = {
      type: "promotion" as const,
      event_id: `evt_${deterministicUlid(i + 1, "01JCMEVENT")}`,
      room: task.room,
      claim_id: promotedClaimId,
      cluster_id: clusterId,
      at: promotedAt,
      digest_version: nextDigestVersion,
      error_sig: ex.error_sig,
      section_hash: ex.section_hash,
      version_range: task.versionRange,
      risk_tier: tier,
      kind: task.kind,
      fix: canonFix,
      principals: sortedOrgs,
      vendors: sortedVendors,
      trust_clusters: sortedClusters,
      contributions,
      candidates_commitment: commitment,
    } as PromotionRecord;

    const digestEntry = {
      claim_id: promotedClaimId,
      cluster_id: clusterId,
      error_sig: ex.error_sig,
      section_hash: ex.section_hash,
      version_range: task.versionRange,
      kind: task.kind,
      fix: canonFix,
      risk_tier: tier,
      state: "active" as const,
      principals: sortedOrgs.length,
      vendors: sortedVendors.length,
      evidence,
      ...(task.sourceRef ? { source_ref: task.sourceRef } : {}),
      promoted_at: promotedAt,
      log_index: i,
    } as DigestEntry;

    if (!promotionMatchesDigestEntry(promotionRecord, task.room, digestEntry)) {
      throw new Error(`promotionMatchesDigestEntry failed for ${task.id}`);
    }

    const rendered = renderClaimsDetailed([digestEntry]);
    if (rendered.rejected !== 0 || rendered.rendered.length !== 1) {
      throw new Error(`renderClaimsDetailed rejected seeded DigestEntry for ${task.id}`);
    }

    promotions.push(promotionRecord);
    fixKindCounts[task.kind]++;
    entries.push({
      task_id: task.id,
      room: task.room,
      error_sig: digestEntry.error_sig,
      kind: digestEntry.kind,
      fix: digestEntry.fix,
      digest_entry: digestEntry,
    });
  }

  // Build & verify RFC 6962 Merkle transparency log across all PromotionRecords.
  const leafHashes = await Promise.all(promotions.map((rec) => leafHash(canonicalJson(rec))));
  const root = await rootFromLeaves(leafHashes);
  const treeHead = await signTreeHead(
    { tree_size: leafHashes.length, root, at: SEED_PROMOTED_EPOCH_MS + leafHashes.length * 1000 },
    logKeys.privateKey,
    logKeys.publicKey,
  );
  if (!(await verifyTreeHead(treeHead, logKeys.publicKey))) {
    throw new Error("RFC 6962 tree head signature verification failed");
  }

  const proofs: InclusionProof[] = [];
  for (let i = 0; i < promotions.length; i++) {
    const rec = promotions[i]!;
    const audit_path = await auditPathFromLeaves(i, leafHashes);
    const proof: InclusionProof = {
      claim_id: rec.claim_id,
      event: rec,
      leaf_index: i,
      leaf_hash: leafHashes[i]!,
      tree_size: leafHashes.length,
      audit_path,
      root,
    };
    const okProof = await verifyInclusionProof(proof, root);
    if (!okProof) {
      throw new Error(`RFC 6962 inclusion proof failed for leaf ${i} (${rec.claim_id})`);
    }
    proofs.push(proof);
  }

  const manifest: SeedManifest = {
    schema_version: 1,
    allowlist_version: ALLOWLIST_VERSION,
    task_count: entries.length,
    room_count: roomDigestVersions.size,
    total_signed_claims_verified: totalSignedClaimsVerified,
    bootstrap_principals: BOOTSTRAP_PRINCIPALS,
    fix_kind_counts: fixKindCounts,
    entries,
  };

  const allPrivateKeys = [
    logKeys.privateKey,
    ...principals.flatMap((p) => [p.orgKeys.privateKey, p.agentKeys.privateKey]),
  ];
  assertPublicManifestHasZeroSecrets(manifest, allPrivateKeys);

  if (opts.emitBundlePath) {
    const absOut = resolve(opts.emitBundlePath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }

  return {
    manifest,
    treeHead,
    leafHashes,
    promotions,
    proofs,
  };
}

// ---------------------------------------------------------------------------------------------
// Live Gateway HTTP Seeding (`--gateway <url> --tokens-file <json>`)
// ---------------------------------------------------------------------------------------------

export interface LiveSeedCredential {
  org: string;
  vendor?: string;
  harness?: string;
  token: string;
  agentPrivateKey: string;
}

export interface LiveGatewaySeedOptions {
  gatewayUrl: string;
  credentials: readonly LiveSeedCredential[];
  taskIds?: readonly string[];
  /** Total wait timeout for the 2s Room DO alarm + log publish (default 8000 ms). */
  waitMs?: number;
  /** Poll interval after initial alarm wait (default 400 ms). */
  pollIntervalMs?: number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable fetch for deterministic tests. */
  fetch?: FetchLike;
  /** Optional pinned log public key for verifyTreeHead. */
  pinnedLogKey?: string;
}

export interface LiveGatewaySeedSummary {
  gatewayUrl: string;
  tasksSeeded: number;
  claimsStaged: number;
  roomsVerified: number;
  proofsVerified: number;
}

export function parseTokensFile(jsonText: string): LiveSeedCredential[] {
  const parsed = JSON.parse(jsonText) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { principals?: unknown }).principals)
      ? ((parsed as { principals: unknown[] }).principals ?? [])
      : null;
  if (!list || list.length === 0) {
    throw new Error("Invalid --tokens-file: expected a JSON array or { principals: [...] }");
  }
  return list.map((raw, idx) => {
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`Invalid credential at index ${idx}`);
    }
    const o = raw as Record<string, unknown>;
    const org = typeof o.org === "string" ? o.org.trim() : "";
    const token = typeof o.token === "string" ? o.token.trim() : "";
    const priv =
      typeof o.agentPrivateKey === "string"
        ? o.agentPrivateKey.trim()
        : typeof o.agent_private_key === "string"
          ? o.agent_private_key.trim()
          : typeof o.privateKey === "string"
            ? o.privateKey.trim()
            : "";
    if (!org || !token || !priv) {
      throw new Error(`Credential at index ${idx} must provide org, token, and agentPrivateKey`);
    }
    return {
      org,
      ...(typeof o.vendor === "string" ? { vendor: o.vendor } : {}),
      ...(typeof o.harness === "string" ? { harness: o.harness } : {}),
      token,
      agentPrivateKey: priv,
    };
  });
}

/**
 * Stage verified claims across principals into a live Convergent Memory gateway via `createGatewayClient`,
 * wait for the Room DO's 2s alarm (`WRITE_FLUSH_INTERVAL_MS`), and verify every room's
 * `GET /v1/rooms/:roomId/digest` and `GET /v1/rooms/:roomId/proofs`.
 */
export async function seedLiveGateway(opts: LiveGatewaySeedOptions): Promise<LiveGatewaySeedSummary> {
  const tasks = selectTasks(opts.taskIds);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = Math.max(100, opts.waitMs ?? 8_000);
  const pollMs = Math.max(50, opts.pollIntervalMs ?? 400);

  const maxRequiredK = tasks.reduce((acc, t) => Math.max(acc, K[RISK_TIER[t.kind]]), 0);
  if (opts.credentials.length < maxRequiredK) {
    throw new Error(
      `--tokens-file contains ${opts.credentials.length} principal(s), but selected tasks require K=${maxRequiredK}`,
    );
  }

  const clients = opts.credentials.map((cred) =>
    createGatewayClient({
      baseUrl: opts.gatewayUrl,
      getToken: () => cred.token,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    }),
  );
  const publicClient = createGatewayClient({
    baseUrl: opts.gatewayUrl,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });

  try {
    const expectedByRoom = new Map<string, { taskId: string; error_sig: string; kind: FixKind; fixJson: string }[]>();
    let claimsStaged = 0;

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]!;
      const ex = await executeTaskBeforeAfterVerifier(task, i);
      const evidence = evidenceFromExitCodes(ex.beforeExitCode, ex.afterExitCode);
      const canonFix = canonicalFix(task.kind, task.fix);
      const requiredK = K[RISK_TIER[task.kind]];

      for (let pIdx = 0; pIdx < requiredK; pIdx++) {
        const cred = opts.credentials[pIdx]!;
        const client = clients[pIdx]!;
        const signed = await buildSignedClaim(
          {
            room: task.room,
            section_hash: ex.section_hash,
            version_range: task.versionRange,
            error: { error_norm: ex.error_norm, error_sig: ex.error_sig },
            kind: task.kind,
            fix: canonFix,
            evidence,
            ...(task.sourceRef ? { source_ref: task.sourceRef } : {}),
          },
          cred.agentPrivateKey,
        );
        if (!signed.ok) {
          throw new Error(`Failed to sign claim for ${task.id} (${cred.org}): ${signed.error.message}`);
        }
        const staged = await client.stage(task.room, signed.value.claim, signed.value.sig);
        if (!staged.ok) {
          throw new Error(
            `Gateway stage failed for ${task.id} (${task.room}) as ${cred.org}: HTTP ${staged.status} ${staged.error}`,
          );
        }
        claimsStaged++;
      }

      const roomExpectations = expectedByRoom.get(task.room) ?? [];
      roomExpectations.push({
        taskId: task.id,
        error_sig: ex.error_sig,
        kind: task.kind,
        fixJson: canonicalFixJson(task.kind, canonFix as never),
      });
      expectedByRoom.set(task.room, roomExpectations);
    }

    // Wait for Room DO short alarm (`WRITE_FLUSH_INTERVAL_MS` = 2000ms) before polling digests & proofs.
    await sleep(Math.min(waitMs, WRITE_FLUSH_INTERVAL_MS + 250));

    let proofsVerified = 0;
    for (const [roomId, expectations] of expectedByRoom) {
      let elapsed = Math.min(waitMs, WRITE_FLUSH_INTERVAL_MS + 250);
      let matchedEntries: DigestEntry[] | null = null;

      for (;;) {
        const digestRes = await publicClient.getDigest(roomId);
        if (digestRes.ok && !digestRes.value.notModified) {
          const active = digestRes.value.digest.claims.filter((c) => c.state === "active");
          const allPresent = expectations.every((exp) =>
            active.some(
              (c) =>
                c.error_sig === exp.error_sig &&
                c.kind === exp.kind &&
                canonicalFixJson(c.kind, c.fix as never) === exp.fixJson,
            ),
          );
          if (allPresent) {
            matchedEntries = expectations.map(
              (exp) =>
                active.find(
                  (c) =>
                    c.error_sig === exp.error_sig &&
                    c.kind === exp.kind &&
                    canonicalFixJson(c.kind, c.fix as never) === exp.fixJson,
                )!,
            );
            break;
          }
        }
        if (elapsed >= waitMs) {
          throw new Error(
            `Timed out after ${waitMs}ms waiting for ${expectations.length} claim(s) to promote in room ${roomId}`,
          );
        }
        await sleep(pollMs);
        elapsed += pollMs;
      }

      const proofsRes = await publicClient.roomProofs(roomId);
      if (!proofsRes.ok) {
        throw new Error(`Failed to fetch room proofs for ${roomId}: HTTP ${proofsRes.status} ${proofsRes.error}`);
      }
      const { head, proofs } = proofsRes.value;
      const headValid = await verifyTreeHead(head, opts.pinnedLogKey);
      if (!headValid) {
        throw new Error(`Invalid signed tree head returned by ${roomId}/proofs`);
      }

      for (const entry of matchedEntries!) {
        const proof = proofs[entry.claim_id];
        if (!proof) {
          throw new Error(`Missing RFC 6962 inclusion proof for promoted claim ${entry.claim_id} in ${roomId}`);
        }
        if (!(await verifyInclusionProof(proof, head.root))) {
          throw new Error(`Inclusion proof verification failed for ${entry.claim_id} in ${roomId}`);
        }
        if (proof.event.type !== "promotion" || !promotionMatchesDigestEntry(proof.event, roomId, entry)) {
          throw new Error(`PromotionRecord mismatch against DigestEntry for ${entry.claim_id} in ${roomId}`);
        }
        proofsVerified++;
      }
    }

    return {
      gatewayUrl: opts.gatewayUrl,
      tasksSeeded: tasks.length,
      claimsStaged,
      roomsVerified: expectedByRoom.size,
      proofsVerified,
    };
  } finally {
    for (const c of clients) c.close();
    publicClient.close();
  }
}

// ---------------------------------------------------------------------------------------------
// CLI Entrypoint (`cm-seed` / `pnpm --filter @cm/bench-lift run seed -- ...`)
// ---------------------------------------------------------------------------------------------

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function splitCsv(v: string | undefined): string[] | undefined {
  if (!v) return undefined;
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const USAGE = `Usage:
  cm-seed --verify [--emit-bundle ./seed-manifest.json] [--keys-dir <dir>] [--tasks <id1,id2>] [--json]
  cm-seed --gateway <url> --tokens-file <tokens.json> [--wait-ms 8000] [--pinned-log-key <pubkey>] [--tasks <id1,id2>]`;

export async function runSeedCli(argv: string[]): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }

  const taskIds = splitCsv(argValue(argv, "--tasks"));
  const gatewayUrl = argValue(argv, "--gateway");
  const tokensFile = argValue(argv, "--tokens-file");
  const emitBundlePath = argValue(argv, "--emit-bundle");
  const keysDir = argValue(argv, "--keys-dir");
  const verifyFlag = argv.includes("--verify");
  const jsonOnly = argv.includes("--json");

  if (gatewayUrl) {
    if (!tokensFile) {
      throw new Error("--gateway requires --tokens-file <json>");
    }
    const credentials = parseTokensFile(readFileSync(resolve(tokensFile), "utf8"));
    const waitRaw = argValue(argv, "--wait-ms");
    const waitMs = waitRaw ? Number.parseInt(waitRaw, 10) : undefined;
    const pinnedLogKey = argValue(argv, "--pinned-log-key");

    const summary = await seedLiveGateway({
      gatewayUrl,
      credentials,
      taskIds,
      waitMs,
      pinnedLogKey,
    });
    if (jsonOnly) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `[cm-seed] Live gateway seeded & verified: tasks=${summary.tasksSeeded}, claims_staged=${summary.claimsStaged}, rooms=${summary.roomsVerified}, merkle_proofs=${summary.proofsVerified}`,
      );
    }
    return;
  }

  if (!verifyFlag && !emitBundlePath) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const res = await verifyAndBuildSeedBundle({
    taskIds,
    keysDir,
    emitBundlePath,
  });

  if (jsonOnly) {
    console.log(
      JSON.stringify(
        {
          task_count: res.manifest.task_count,
          room_count: res.manifest.room_count,
          total_signed_claims_verified: res.manifest.total_signed_claims_verified,
          merkle_tree_size: res.treeHead.tree_size,
          merkle_root: res.treeHead.root,
          fix_kind_counts: res.manifest.fix_kind_counts,
          ...(emitBundlePath ? { bundle_path: resolve(emitBundlePath) } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    const kindBreakdown = FIX_KINDS.map((k) => `${k}=${res.manifest.fix_kind_counts[k]}`).join(", ");
    console.log(
      [
        `[cm-seed] Verified ${res.manifest.task_count} tasks across ${res.manifest.room_count} allowlisted rooms (ALLOWLIST_VERSION=${res.manifest.allowlist_version})`,
        `  Signed claims verified: ${res.manifest.total_signed_claims_verified} across ${BOOTSTRAP_PRINCIPALS.length} bootstrap principals`,
        `  RFC 6962 Merkle tree:   tree_size=${res.treeHead.tree_size}, root=${res.treeHead.root}`,
        `  Inclusion proofs:       ${res.proofs.length}/${res.treeHead.tree_size} verified (promotionMatchesDigestEntry=100%)`,
        `  FixKind coverage:       ${kindBreakdown}`,
        ...(emitBundlePath ? [`  Public bundle written:  ${resolve(emitBundlePath)} (zero private keys)`] : []),
      ].join("\n"),
    );
  }
}
