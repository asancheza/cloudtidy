import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { configuration, demoReport, scan, ALL_SERVICES, PROVIDERS } from "./scanner.js";
import { openStore } from "./store.js";
import { createAuth } from "./auth.js";
import { createOperations } from "./operations.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const assets = new Map([
  ["/", ["index.html", "text/html"]], ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]]
]);
export const keyFor = (report, r) => JSON.stringify([report.mode, r.provider || "aws", r.account, r.region, r.namespace || "", r.id]);
const legacyKey = (report, r) => `${report.mode}:${r.account}:${r.region}:${r.id}`;
const statuses = new Set(["pending", "reviewed", "dismissed"]);

function coverageKey(row) {
  return JSON.stringify([row.provider || "aws", row.account || "", row.service || row.kind, row.scanScope || row.region]);
}

export function scanHistory(previous, next) {
  const before = new Map(previous.resources.map(r => [keyFor(previous, r), r]));
  const after = new Map(next.resources.map(r => [keyFor(next, r), r]));
  const currentCoverage = new Set((next.coverage || []).map(coverageKey));
  const events = [];
  for (const [key, resource] of after) {
    const old = before.get(key);
    const fields = old ? ["state", "owner", "candidate", "protected", "estimatedMonthlyCost", "tags", "usage", "dependencies",
      "retention", "readiness", "reportedCosts"].filter(field => JSON.stringify(old[field]) !== JSON.stringify(resource[field])) : [];
    if (!old || fields.length) events.push({ type: old ? "changed" : "added", name: resource.name, provider: resource.provider || "aws",
      account: resource.account, id: resource.id, fields });
  }
  for (const [key, resource] of before) {
    if (previous.mode === next.mode && !after.has(key) && currentCoverage.has(coverageKey(resource)))
      events.push({ type: "no-longer-listed", name: resource.name, provider: resource.provider || "aws", account: resource.account, id: resource.id, fields: [] });
  }
  return { id: randomUUID(), timestamp: next.scannedAt, type: "scan", mode: next.mode, resources: next.resources.length,
    eventCount: events.length, truncated: events.length > 100, events: events.slice(0, 100),
    note: "No longer listed is an inventory observation, not proof of deletion. Scope changes are excluded from removal detection." };
}

export async function createApp({ config = configuration(), directory = join(root, ".data"), scanner = scan, run, fetcher, authClient } = {}) {
  const store = await openStore(directory, { report: demoReport(), reviews: {}, history: [] });
  let state = store.state();
  let busy = false;
  const auth = createAuth(config.operations, store, authClient);
  function commit(next, entry) {
    store.commit(next, entry);
    state = next;
  }
  function applyScan(report, actor) {
    const entry = { ...scanHistory(state.report, report), actor };
    commit({ ...state, report, history: [] }, entry);
  }
  const operations = createOperations({ config, store, getState: () => state, applyScan,
    isBusy: () => busy, setBusy: value => { busy = value; }, scanner: { live: scanner, demo: demoReport, keyFor },
    ...(run ? { run } : {}), ...(fetcher ? { fetcher } : {}) });
  function snapshot(identity) {
    return { ...state.report, resources: state.report.resources.map(r => ({
      ...r, provider: r.provider || "aws", key: keyFor(state.report, r),
      review: state.reviews[keyFor(state.report, r)] || ((r.provider || "aws") === "aws" ? state.reviews[legacyKey(state.report, r)] : null) || "pending"
    })), configuration: { live: config.live, regions: config.regions, repositories: config.repositories,
      services: config.services, availableServices: ALL_SERVICES, providers: config.providers, availableProviders: PROVIDERS,
      azureSubscriptions: config.azureSubscriptions, azureServices: config.azureServices,
      gcpProjects: config.gcpProjects, gcpServices: config.gcpServices,
      kubeContexts: config.kubeContexts, kubeNamespaces: config.kubeNamespaces, kubeServices: config.kubeServices,
      kubeFlavor: config.kubeFlavor, billingProviders: config.billingProviders,
      telemetry: config.operations.telemetry, evidence: config.evidence, resourceCosts: config.resourceCosts },
      history: store.history(), busy, operations: operations.summary(), identity };
  }
  const server = createServer(async (req, res) => {
    const host = req.headers.host || "";
    const internal = config.operations.mode === "internal";
    const allowedHost = internal ? host === new URL(config.operations.publicUrl).host : /^(?:127\.0\.0\.1|localhost):\d+$/.test(host);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader("Cache-Control", "no-store");
    const json = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (!allowedHost) return json(403, { error: "Host is not allowed for this deployment." });
    let path;
    try { path = new URL(req.url, `http://${host}`).pathname; }
    catch { return json(400, { error: "Invalid request URL." }); }
    const identity = auth.identity(req);
    if (req.method === "GET" && path === "/health") return json(operations.healthy() ? 200 : 503,
      { status: operations.healthy() ? "ok" : "degraded", storage: "sqlite", mode: config.operations.mode });
    if (req.method === "GET" && path === "/api/session") return json(200, { identity, mode: config.operations.mode });
    if (req.method === "GET" && internal && ["/auth/login", "/auth/callback"].includes(path)) {
      try { await auth[path === "/auth/login" ? "start" : "callback"](req, res); }
      catch (error) { console.error("OIDC login rejected:", error.code || error.name); json(401, { error: "Sign-in failed. Check identity-provider and organization configuration." }); }
      return;
    }
    if (req.method === "GET" && assets.has(path)) {
      const [file, type] = assets.get(path);
      try { res.writeHead(200, { "Content-Type": `${type}; charset=utf-8` }); res.end(await readFile(join(root, "web", file))); }
      catch (error) { console.error("Asset read failed:", error.message); res.destroy(); }
      return;
    }
    if (!identity) return json(401, { error: "Sign in with your organization's identity provider.", login: "/auth/login" });
    if (req.method === "GET" && path === "/api/history") return json(200, store.history());
    if (req.method === "GET" && path === "/api/audit") {
      const before = Number(new URL(req.url, `http://${host}`).searchParams.get("before") || Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(before) || before < 1) return json(400, { error: "Invalid audit cursor." });
      return json(200, store.history(100, before));
    }
    if (req.method === "GET" && path === "/api/jobs") return json(200, operations.jobs().slice(0, 50));
    if (req.method === "GET" && path === "/api/proposals") return json(200, operations.summary().proposals);
    if (req.method === "GET" && ["/api/report", "/api/export"].includes(path)) {
      if (path === "/api/export") res.setHeader("Content-Disposition", 'attachment; filename="cloudtidy-report.json"');
      return json(200, snapshot(identity));
    }
    const mutations = ["/api/scan", "/api/review", "/api/jobs", "/api/schedule", "/api/backup", "/api/proposals", "/api/proposals/publish", "/auth/logout"];
    if (req.method !== "POST" || !mutations.includes(path)) return json(404, { error: "Not found." });
    const origin = internal ? new URL(config.operations.publicUrl).origin : `http://${host}`;
    if (req.headers.origin !== origin || !req.headers["content-type"]?.startsWith("application/json"))
      return json(403, { error: "Same-origin JSON requests are required." });
    if (path === "/auth/logout") { auth.logout(req, res); return json(200, { loggedOut: true }); }
    const adminOnly = ["/api/schedule", "/api/backup", "/api/proposals/publish"].includes(path);
    if (identity.role === "viewer" || (adminOnly && identity.role !== "admin")) return json(403, { error: "Your role does not permit this action." });
    if (path !== "/api/jobs" && busy) return json(409, { error: "A scan or save is in progress. Retry when it finishes." });
    if (path === "/api/jobs") {
      const waiting = operations.jobs().filter(j => ["queued", "running"].includes(j.status)).length;
      if (waiting >= 3) return json(409, { error: "Scan queue is full." });
    }
    const ownsBusy = path !== "/api/jobs";
    if (ownsBusy) busy = true;
    try {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (Buffer.byteLength(raw) > 8192) { json(413, { error: "Request is too large." }); return; }
      }
      let body;
      try { body = JSON.parse(raw); } catch { return json(400, { error: "Invalid JSON." }); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(400, { error: "Expected an object." });
      if (path === "/api/jobs") {
        if (!["demo", "live"].includes(body.mode) || (body.mode === "live" && !config.live)) return json(400, { error: "Invalid or disabled scan mode." });
        return json(202, operations.enqueue(body.mode, identity.subject));
      }
      if (path === "/api/schedule") return json(200, operations.schedule(body.minutes, identity.subject));
      if (path === "/api/backup") return json(200, await store.backup());
      if (path === "/api/proposals") {
        const resource = snapshot(identity).resources.find(r => r.key === body.key && r.candidate);
        if (!resource) return json(400, { error: "Choose an eligible candidate." });
        return json(200, operations.draft(resource, body.key, identity.subject));
      }
      if (path === "/api/proposals/publish") return json(200, await operations.publish(body.id, identity.subject, body.approved === true));
      if (path === "/api/scan") {
        if (!["demo", "live"].includes(body.mode)) return json(400, { error: "Choose demo or live." });
        if (body.mode === "live" && !config.live) return json(400, { error: "Live scanning is not configured." });
        const report = body.mode === "demo" ? demoReport() : await scanner(config);
        applyScan(report, identity.subject);
      } else {
        const resource = state.report.resources.find(r => keyFor(state.report, r) === body.key && r.candidate);
        if (!resource || !statuses.has(body.status)) return json(400, { error: "Invalid candidate or review status." });
        const entry = { id: randomUUID(), timestamp: new Date().toISOString(), type: "review", mode: state.report.mode, actor: identity.subject,
          resources: state.report.resources.length, eventCount: 1, events: [{ type: `review-${body.status}`, name: resource.name,
            provider: resource.provider || "aws", account: resource.account, id: resource.id, fields: [] }] };
        commit({ ...state, reviews: { ...state.reviews, [body.key]: body.status }, history: [] }, entry);
      }
      busy = false;
      json(200, snapshot(identity));
    } catch (error) {
      console.error("CloudTidy operation failed:", error.message);
      const operational = !["/api/scan", "/api/review"].includes(path);
      if (path === "/api/scan") {
        try { store.audit({ type: "scan-failed", actor: identity.subject, events: [], eventCount: 0, note: error.message }); }
        catch (auditError) { console.error("Failure audit could not be persisted:", auditError.message); }
      }
      json(operational ? 400 : 500, { error: operational ? error.message : path === "/api/scan" ? `Scan failed. Previous report preserved. ${error.message}` : "Review could not be saved. Previous status preserved." });
    } finally { if (ownsBusy) busy = false; operations.drain(); }
  });
  server.on("close", () => { operations.close().then(() => store.close()).catch(error => console.error("Store close failed:", error.message)); });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4318);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
  const server = await createApp();
  server.listen(port, "127.0.0.1", () => console.log(`CloudTidy: http://127.0.0.1:${port}`));
  server.on("error", error => { console.error(error.message); process.exitCode = 1; });
  process.once("SIGTERM", () => server.close());
  process.once("SIGINT", () => server.close());
}
