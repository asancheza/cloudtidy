import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { request as httpRequest } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import * as oidc from "openid-client";
import { configuration, demoReport, scan } from "../src/scanner.js";
import { createApp, keyFor } from "../src/server.js";
import { openStore } from "../src/store.js";
import { enrichEvidence, observedUsage } from "../src/evidence.js";
import { resourceCosts } from "../src/resource-costs.js";
import { createOperations, readWithRetries } from "../src/operations.js";
import { kubernetesInventory } from "../src/kubernetes-inventory.js";

const now = new Date("2026-12-19T15:00:00Z");
async function directory(t) {
  return mkdtemp(join(tmpdir(), "cloudtidy-enterprise-"));
}
function hostRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: options.method || "GET", headers: options.headers }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        const headers = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        resolve({ status: response.statusCode, headers, json: async () => JSON.parse(Buffer.concat(chunks).toString()) });
      });
    });
    request.on("error", reject); request.end(options.body);
  });
}
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Operation did not settle.");
}

test("SQLite migration, durable audit, backup restore and single-process lease", async t => {
  const path = await directory(t), initial = { report: demoReport(), reviews: {}, history: [] };
  t.after(() => rm(path, { recursive: true }));
  await writeFile(join(path, "state.json"), JSON.stringify(initial));
  const store = await openStore(path, initial);
  try {
    await assert.rejects(openStore(path, initial), /already owned/);
    for (let i = 0; i < 130; i++) store.audit({ type: "test", events: [], eventCount: 0 });
    assert.equal(store.history().length, 50);
    const page = store.history(100);
    assert.equal(store.history(100, page.at(-1).sequence).length, 30);
    const backup = await store.backup();
    assert.equal((await stat(join(path, backup.name))).mode & 0o777, 0o600);
    const restored = new DatabaseSync(join(path, backup.name));
    assert.equal(restored.prepare("SELECT count(*) AS n FROM audit").get().n, 130);
    assert.equal(restored.prepare("SELECT body FROM settings WHERE id='process-lease'").get(), undefined);
    assert.equal(JSON.parse(restored.prepare("SELECT body FROM state").get().body).report.resources.length, 41);
    restored.close();
  } finally { store.close(); }
  const reopened = await openStore(path, initial);
  assert.equal(reopened.history(200).length, 131);
  reopened.close();
});

test("jobs persist, preserve reports on failure and never send demo alerts", async t => {
  const path = await directory(t), config = configuration({ CLOUDTIDY_LIVE: "1",
    CLOUDTIDY_SLACK_WEBHOOK: "https://hooks.slack.com/services/TEST/TEST/TEST" });
  let external = 0;
  const server = await createApp({ directory: path, config, scanner: async () => { throw new Error("Denied provider"); },
    fetcher: async () => { external++; throw new Error("Unexpected send"); } });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(path, { recursive: true }); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body) => fetch(base + route, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const original = await (await fetch(base + "/api/report")).json();
  assert.equal((await post("/api/jobs", { mode: "live" })).status, 202);
  await until(async () => (await (await fetch(base + "/api/jobs")).json())[0].status === "failed");
  const preserved = await (await fetch(base + "/api/report")).json();
  assert.equal(preserved.scannedAt, original.scannedAt);
  assert.ok(preserved.history.some(e => e.type === "scan-failed"));
  assert.equal((await post("/api/jobs", { mode: "demo" })).status, 202);
  await until(async () => (await (await fetch(base + "/api/jobs")).json())[0].status === "completed");
  assert.equal(external, 0);
  assert.equal((await post("/api/schedule", { minutes: 1 })).status, 400);
  assert.equal((await post("/api/schedule", { minutes: 60 })).status, 200);
  assert.equal((await post("/api/backup", {})).status, 200);
});

test("transient read retries are bounded; permission, billing and publications never retry", async () => {
  let calls = 0;
  const run = async () => { calls++; throw new Error("Throttling 429"); };
  await assert.rejects(readWithRetries(run, "aws", ["ec2", "describe-volumes"], async () => {}), /Throttling/);
  assert.equal(calls, 3);
  for (const [command, args] of [["aws", ["ce", "get-cost-and-usage"]], ["bq", ["query"]], ["az", ["rest", "--method", "post"]]]) {
    calls = 0;
    await assert.rejects(readWithRetries(run, command, args, async () => {}));
    assert.equal(calls, 1);
  }
  calls = 0;
  await assert.rejects(readWithRetries(async () => { calls++; throw new Error("AccessDenied"); }, "aws", ["ec2", "describe-volumes"], async () => {}));
  assert.equal(calls, 1);
});

test("resource evidence distinguishes unknown, observed zeros, consumers and backup metadata", async () => {
  const config = configuration({ CLOUDTIDY_TELEMETRY: "aws" });
  const volume = { provider: "aws", account: "123", region: "us-east-1", kind: "EBS", id: "vol-1", details: {} };
  const instance = { ...volume, kind: "EC2", id: "i-1", references: [{ kind: "EBS", id: "vol-1" }] };
  const snapshot = { ...volume, kind: "SNAPSHOT", id: "snap-1", references: [{ kind: "EBS", id: "vol-1" }] };
  await enrichEvidence([volume, instance, snapshot], config, async (_, args) => {
    assert.equal(args[0], "cloudwatch");
    return { Datapoints: args.includes("CPUUtilization") ? [{ Average: 1 }] : [] };
  }, now);
  assert.equal(volume.usage.status, "unknown");
  assert.deepEqual(volume.dependencies.consumers.map(c => c.id), ["i-1"]);
  assert.deepEqual(volume.retention.metadata["Related owned snapshots"], ["snap-1"]);
  assert.equal(instance.readiness.status, "blocked");
  assert.equal(snapshot.usage.status, "unknown");
  assert.equal(observedUsage([0], {}, "one sample").status, "zero-observed");
  assert.throws(() => observedUsage([null], {}, "invalid"), /Invalid/);
  await assert.rejects(enrichEvidence([volume], config, async () => ({}), now), /omitted/);
});

test("Azure and GCP CPU use explicit resource scopes and transient credentials", async () => {
  const config = configuration({ CLOUDTIDY_PROVIDERS: "azure,gcp", CLOUDTIDY_AZURE_SUBSCRIPTIONS: "00000000-0000-0000-0000-000000000000",
    CLOUDTIDY_GCP_PROJECTS: "demo-project", CLOUDTIDY_TELEMETRY: "azure,gcp" });
  const vm = { provider: "azure", account: config.azureSubscriptions[0], kind: "AZ_VM", id: "/subscriptions/test/vm", details: {} };
  const gcp = { provider: "gcp", account: "demo-project", kind: "GCP_VM", id: "vm", metricId: "12345", details: {} };
  await enrichEvidence([vm, gcp], config, async (command, args) => {
    if (command === "az") { assert.ok(args.includes(vm.id)); return { value: [{ timeseries: [{ data: [{ average: 0 }, {}] }] }] }; }
    assert.deepEqual(args, ["auth", "print-access-token", "--project", "demo-project"]);
    return { accessToken: "synthetic-transient-token" };
  }, now, async (url, options) => {
    assert.equal(url.hostname, "monitoring.googleapis.com");
    assert.ok(url.searchParams.get("filter").includes('"12345"'));
    assert.equal(options.redirect, "error");
    return new Response(JSON.stringify({ timeSeries: [{ points: [{ value: { doubleValue: 0.1 } }] }] }));
  });
  assert.equal(vm.usage.status, "zero-observed");
  assert.equal(gcp.usage.status, "activity-observed");
  assert.equal(JSON.stringify([vm, gcp]).includes("synthetic-transient-token"), false);
});

test("S3 Object Lock blocks candidacy; locked storage metadata is read without objects", async () => {
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "S3", CLOUDTIDY_EVIDENCE: "1" });
  const report = await scan(config, async (_, args) => {
    switch (args[1]) {
      case "get-caller-identity": return { Account: "123456789012" };
      case "list-buckets": return { Buckets: [{ Name: "preview", BucketRegion: "us-east-1" }] };
      case "get-bucket-tagging": return { TagSet: [{ Key: "Environment", Value: "preview" }, { Key: "cloudtidy:expires-at", Value: "2026-01-01T00:00:00Z" }] };
      case "get-bucket-versioning": return { Status: "Enabled" };
      case "get-object-lock-configuration": return { ObjectLockConfiguration: { ObjectLockEnabled: "Enabled" } };
      default: throw new Error("Unexpected read");
    }
  }, now);
  assert.equal(report.resources[0].candidate, false);
  assert.equal(report.resources[0].readiness.status, "blocked");
});

test("PVC evidence verifies matching PV and keeps only reclaim metadata", async () => {
  const config = configuration({ CLOUDTIDY_PROVIDERS: "kubernetes", CLOUDTIDY_KUBE_CONTEXTS: "test",
    CLOUDTIDY_KUBE_NAMESPACES: "preview", CLOUDTIDY_KUBE_SERVICES: "KUBE_PVC", CLOUDTIDY_EVIDENCE: "1" });
  const data = await kubernetesInventory(config, async (_, args) => {
    if (args.includes("namespace")) return { kind: "Namespace", metadata: { name: "preview", uid: "ns" } };
    if (args.includes("persistentvolume")) return { kind: "PersistentVolume", metadata: { name: "pv" },
      spec: { claimRef: { uid: "pvc" }, persistentVolumeReclaimPolicy: "Retain", csi: { secret: "never-store" } } };
    return { items: [{ metadata: { uid: "pvc", name: "data", namespace: "preview" }, spec: { volumeName: "pv" } }] };
  });
  assert.equal(data.resources[0].details["PV reclaim policy"], "Retain");
  assert.equal(JSON.stringify(data).includes("never-store"), false);
});

test("resource costs join exact identities, preserve currencies and never invent savings", async () => {
  const config = configuration({ CLOUDTIDY_RESOURCE_COSTS: "aws" });
  const vm = { provider: "aws", account: "123456789012", id: "i-1", kind: "EC2", estimatedMonthlyCost: null };
  await resourceCosts([vm], config, async (_, args) => {
    assert.equal(args[1], "get-cost-and-usage-with-resources");
    assert.ok(args.includes("Start=2026-12-05,End=2026-12-19"));
    return { ResultsByTime: [{ Groups: [
      { Keys: ["i-1"], Metrics: { UnblendedCost: { Amount: "12", Unit: "USD" } } },
      { Keys: ["i-1"], Metrics: { UnblendedCost: { Amount: "2", Unit: "EUR" } } },
      { Keys: ["unmatched"], Metrics: { UnblendedCost: { Amount: "99", Unit: "USD" } } }
    ] }] };
  }, now);
  assert.deepEqual(vm.reportedCosts.map(c => [c.currency, c.amount]), [["USD", 12], ["EUR", 2]]);
  assert.equal(vm.estimatedMonthlyCost, null);
  await assert.rejects(resourceCosts([vm], config, async () => ({ NextPageToken: "more", ResultsByTime: [] }), now), /truncated/);
});

test("internal configuration is fail-closed and AWS identities cannot escape the allowlist", async () => {
  assert.throws(() => configuration({ CLOUDTIDY_MODE: "internal" }));
  assert.throws(() => configuration({ CLOUDTIDY_SCAN_MINUTES: "60" }), /live mode/);
  assert.throws(() => configuration({ CLOUDTIDY_SLACK_WEBHOOK: "https://evil.example/services/test" }), /Slack/);
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_AWS_ACCOUNTS: "123456789012", CLOUDTIDY_AWS_PROFILE: "readonly" });
  let calls = 0;
  await assert.rejects(scan(config, async (_, args) => {
    calls++; assert.deepEqual(args.slice(-2), ["--profile", "readonly"]);
    return { Account: "000000000000" };
  }, now), /outside/);
  assert.equal(calls, 1);
});

test("OIDC verifies real signed tokens, PKCE, state, nonce, organization membership and API roles", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const badKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
  let nonce, subject = "admin-sub", tenant = "approved", wrongSignature = false;
  const client = { ...oidc, discovery: (url, id, metadata) => oidc.discovery(url, id, metadata, undefined, {
    [oidc.customFetch]: async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname.includes(".well-known")) return new Response(JSON.stringify({ issuer: "https://idp.example.com",
        authorization_endpoint: "https://idp.example.com/authorize", token_endpoint: "https://idp.example.com/token",
        jwks_uri: "https://idp.example.com/jwks", response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"] }));
      if (url.pathname === "/jwks") return new Response(JSON.stringify({ keys: [jwk] }));
      assert.equal(url.pathname, "/token");
      assert.ok(new URLSearchParams(options.body).get("code_verifier"));
      const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
      const data = `${encode({ alg: "RS256", kid: "test-key" })}.${encode({ iss: "https://idp.example.com",
        aud: "cloudtidy", sub: subject, tid: tenant, nonce, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })}`;
      const token = `${data}.${sign("RSA-SHA256", Buffer.from(data), wrongSignature ? badKey : privateKey).toString("base64url")}`;
      return new Response(JSON.stringify({ token_type: "Bearer", access_token: "synthetic-token", id_token: token }));
    }
  }) };
  const config = configuration({ CLOUDTIDY_MODE: "internal", CLOUDTIDY_PUBLIC_URL: "https://cloudtidy.example.com",
    CLOUDTIDY_OIDC_ISSUER: "https://idp.example.com", CLOUDTIDY_OIDC_CLIENT_ID: "cloudtidy",
    CLOUDTIDY_OIDC_ORG_CLAIM: "tid", CLOUDTIDY_OIDC_ORG_VALUE: "approved",
    CLOUDTIDY_OIDC_ADMINS: "admin-sub", CLOUDTIDY_OIDC_REVIEWERS: "reviewer-sub" });
  const path = await directory(t), server = await createApp({ config, directory: path, authClient: client });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(path, { recursive: true }); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Host: "cloudtidy.example.com" };
  async function login(badState = false, badNonce = false) {
    const start = await hostRequest(base + "/auth/login", { headers, redirect: "manual" });
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location"));
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    nonce = badNonce ? "different" : location.searchParams.get("nonce");
    const state = badState ? "incorrect" : location.searchParams.get("state");
    const cookie = start.headers.getSetCookie()[0].split(";")[0];
    const result = await hostRequest(base + `/auth/callback?code=synthetic-code&state=${state}`,
      { headers: { ...headers, Cookie: cookie }, redirect: "manual" });
    return { result, cookie: result.headers.getSetCookie().find(s => s.startsWith("__Host-cloudtidy="))?.split(";")[0] };
  }
  assert.equal((await hostRequest(base + "/api/report", { headers })).status, 401);
  const admin = await login();
  assert.equal(admin.result.status, 302);
  assert.ok(admin.result.headers.getSetCookie().some(s => s.includes("Secure; HttpOnly") || s.includes("HttpOnly; Secure")));
  let report = await (await hostRequest(base + "/api/report", { headers: { ...headers, Cookie: admin.cookie } })).json();
  assert.equal(report.identity.role, "admin");
  const candidate = report.resources.find(r => r.candidate);
  subject = "viewer-sub";
  const viewer = await login();
  const post = (cookie, route, body) => hostRequest(base + route, { method: "POST", headers: { ...headers, Cookie: cookie,
    Origin: "https://cloudtidy.example.com", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post(viewer.cookie, "/api/review", { key: candidate.key, status: "reviewed" })).status, 403);
  subject = "reviewer-sub";
  const reviewer = await login();
  assert.equal((await post(reviewer.cookie, "/api/review", { key: candidate.key, status: "reviewed" })).status, 200);
  assert.equal((await post(reviewer.cookie, "/api/backup", {})).status, 403);
  tenant = "foreign";
  assert.equal((await login()).result.status, 401);
  tenant = "approved";
  assert.equal((await login(true)).result.status, 401);
  assert.equal((await login(false, true)).result.status, 401);
  wrongSignature = true;
  assert.equal((await login()).result.status, 401);
  assert.equal((await post(admin.cookie, "/auth/logout", {})).status, 200);
  assert.equal((await hostRequest(base + "/api/report", { headers: { ...headers, Cookie: admin.cookie } })).status, 401);
});

test("GitHub proposals require reviewed fresh live candidates and approval; uncertain publication cannot duplicate", async t => {
  const path = await directory(t), config = configuration({ CLOUDTIDY_GITHUB_PROPOSALS: "1", CLOUDTIDY_REPOSITORIES: "acme/app" });
  const report = demoReport(); report.mode = "live";
  const resource = report.resources.find(r => r.candidate); resource.repository = "acme/app";
  let state = { report, reviews: { [keyFor(report, resource)]: "reviewed" } }, calls = 0;
  const store = await openStore(path, { ...state, history: [] });
  const ops = createOperations({ config, store, getState: () => state, applyScan: () => {}, isBusy: () => false, setBusy: () => {},
    scanner: { keyFor, live: scan, demo: demoReport }, run: async (_, args) => {
      calls++; assert.deepEqual(args.slice(0, 2), ["api", "repos/acme/app/issues"]);
      return { number: 12, html_url: "https://github.com/acme/app/issues/12" };
    } });
  t.after(async () => { await ops.close(); store.close(); await rm(path, { recursive: true }); });
  const proposal = ops.draft(resource, keyFor(report, resource), "reviewer");
  assert.ok(proposal.body.includes("NOT approval"));
  await assert.rejects(ops.publish(proposal.id, "admin", false), /approval/);
  assert.equal(calls, 0);
  const published = await ops.publish(proposal.id, "admin", true);
  assert.equal(published.status, "published"); assert.equal(calls, 1);
  await assert.rejects(ops.publish(proposal.id, "admin", true));
  assert.throws(() => ops.draft(resource, keyFor(report, resource), "reviewer"), /Reconcile/);
  state = { ...state, report: { ...report, mode: "demo" } };
  const second = report.resources.find(r => r.candidate && r.id !== resource.id);
  const demo = ops.draft(second, keyFor(state.report, second), "reviewer");
  await assert.rejects(ops.publish(demo.id, "admin", true));
  assert.equal(calls, 1);
});

test("scheduled jobs and restart recovery deduplicate Slack notices, including uncertain delivery", async t => {
  const path = await directory(t);
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SLACK_WEBHOOK: "https://hooks.slack.com/services/TEST/TEST/TEST" });
  const report = demoReport(); report.mode = "live"; report.resources = report.resources.filter(r => r.candidate).slice(0, 1);
  let state = { report, reviews: {} }, busy = false, deliveries = 0, scans = 0;
  const store = await openStore(path, { ...state, history: [] });
  store.put("jobs", "interrupted", { id: "interrupted", status: "running", mode: "live", actor: "test" });
  store.put("jobs", "resume", { id: "resume", status: "queued", mode: "live", actor: "test" });
  const ops = createOperations({ config, store, getState: () => state, applyScan: next => { state = { ...state, report: next }; },
    isBusy: () => busy, setBusy: value => { busy = value; }, scanner: { keyFor, demo: demoReport, live: async () => { scans++; return report; } },
    fetcher: async () => { deliveries++; throw new Error("Uncertain network response"); } });
  t.after(async () => { await ops.close(); store.close(); await rm(path, { recursive: true }); });
  await until(() => ops.jobs().find(j => j.id === "resume").status === "completed");
  assert.equal(ops.jobs().find(j => j.id === "interrupted").status, "failed");
  assert.match(ops.jobs().find(j => j.id === "resume").alertError, /uncertain/);
  const next = ops.enqueue("live", "test");
  await until(() => ops.jobs().find(j => j.id === next.id).status === "completed");
  assert.equal(deliveries, 1);
  const schedule = ops.schedule(5, "admin");
  store.put("settings", "schedule", { ...schedule, nextAt: 0 });
  await until(() => ops.jobs().some(j => j.actor === "scheduler" && j.status === "completed"));
  assert.equal(scans, 3);
  assert.equal(deliveries, 1);
});

test("Azure/GCP resource-cost joins use explicit billing scopes and reject foreign continuation links", async () => {
  const subscription = "00000000-0000-0000-0000-000000000000";
  const config = configuration({ CLOUDTIDY_PROVIDERS: "azure,gcp", CLOUDTIDY_AZURE_SUBSCRIPTIONS: subscription,
    CLOUDTIDY_GCP_PROJECTS: "demo-project", CLOUDTIDY_RESOURCE_COSTS: "azure,gcp",
    CLOUDTIDY_GCP_DETAILED_BILLING_TABLE: "export-project.dataset.detailed_export" });
  const azure = { provider: "azure", account: subscription, id: `/subscriptions/${subscription}/resourcegroups/demo/providers/microsoft.compute/virtualmachines/vm` };
  const gcp = { provider: "gcp", account: "demo-project", id: "https://www.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/instances/vm" };
  await resourceCosts([azure, gcp], config, async (command, args) => {
    if (command === "az") {
      assert.ok(args.includes(subscription));
      assert.equal(JSON.parse(args[args.indexOf("--body") + 1]).dataset.grouping[0].name, "ResourceId");
      return { properties: { columns: [{ name: "ResourceId" }, { name: "Currency" }, { name: "PreTaxCost" }],
        rows: [[azure.id.toUpperCase(), "USD", 8]] } };
    }
    assert.equal(command, "bq"); assert.ok(args.includes("--maximum_bytes_billed=1000000000"));
    assert.ok(args.at(-1).includes("resource.name"));
    return [{ resource_id: "//compute.googleapis.com/projects/demo-project/zones/us-central1-a/instances/vm", currency: "EUR", amount: 9 }];
  }, now);
  assert.equal(azure.reportedCosts[0].amount, 8);
  assert.equal(gcp.reportedCosts[0].amount, 9);
  await assert.rejects(resourceCosts([azure], { ...config, resourceCosts: ["azure"] }, async () => ({
    properties: { columns: [{ name: "ResourceId" }, { name: "Currency" }, { name: "PreTaxCost" }], rows: [],
      nextLink: "https://evil.example/steal" }
  }), now), /pagination/);
});

test("uncertain GitHub publication persists, blocks duplicates and never retries", async t => {
  const path = await directory(t);
  const config = configuration({ CLOUDTIDY_GITHUB_PROPOSALS: "1", CLOUDTIDY_REPOSITORIES: "acme/app" });
  const report = demoReport(); report.mode = "live";
  const resource = report.resources.find(r => r.candidate); resource.repository = "acme/app";
  let state = { report, reviews: { [keyFor(report, resource)]: "reviewed" }, history: [] };
  let store = await openStore(path, state), calls = 0;
  const make = () => createOperations({ config, store, getState: () => state, applyScan: () => {}, isBusy: () => false, setBusy: () => {},
    scanner: { keyFor, live: scan, demo: demoReport }, run: async () => { calls++; throw new Error("Lost response after POST"); } });
  let ops = make();
  t.after(async () => { await ops.close(); store.close(); await rm(path, { recursive: true }); });
  const proposal = ops.draft(resource, keyFor(report, resource), "reviewer");
  state = { ...state, report: { ...report, scannedAt: "2026-12-20T00:00:00Z" } };
  await assert.rejects(ops.publish(proposal.id, "admin", true), /fresh/);
  assert.equal(calls, 0);
  state = { ...state, report };
  await assert.rejects(ops.publish(proposal.id, "admin", true), /uncertain/);
  assert.equal(store.get("proposals", proposal.id).status, "uncertain");
  await ops.close(); store.close();
  store = await openStore(path, state); ops = make();
  await assert.rejects(ops.publish(proposal.id, "admin", true));
  assert.throws(() => ops.draft(resource, keyFor(report, resource), "reviewer"), /Reconcile/);
  assert.equal(calls, 1);
});
