export async function createDemoClient(url, options = {}) {
  const response = await (options.fetcher || fetch)(url);
  if (!response.ok) throw new Error(`Demo dataset could not be loaded (${response.status}).`);
  const base = await response.json();
  if (base.mode !== "demo" || !Array.isArray(base.resources) || base.configuration?.live !== false || base.operations?.mode !== "static")
    throw new Error("GitHub Pages accepts only the bundled synthetic dataset.");
  const storageKey = `cloudtidy-static-v1:${url.pathname}`;
  const empty = () => ({ reviews: {}, history: [], jobs: [], proposals: [] });
  let state = empty(), storage = null, warning = null;
  try {
    storage = options.storage === null ? null : options.storage || globalThis.localStorage;
    const saved = storage?.getItem(storageKey);
    if (saved) {
      const value = JSON.parse(saved);
      if (!value.reviews || typeof value.reviews !== "object" || Array.isArray(value.reviews)
        || !Object.values(value.reviews).every(status => ["pending", "reviewed", "dismissed"].includes(status))
        || !["history", "jobs", "proposals"].every(key => Array.isArray(value[key])))
        throw new Error("Invalid demo preferences.");
      state = { reviews: value.reviews, history: value.history.slice(0, 50), jobs: value.jobs.slice(0, 10), proposals: value.proposals.slice(0, 20) };
    }
    if (!storage) warning = "Browser storage unavailable; demo changes last only for this tab.";
  } catch {
    storage = null;
    warning = "Demo preferences could not be restored. Changes last only for this tab; no server data is affected.";
  }
  function commit(next) {
    if (storage) {
      try { storage.setItem(storageKey, JSON.stringify(next)); }
      catch (error) { throw new Error("Demo change could not be saved. Previous browser state was preserved.", { cause: error }); }
    }
    state = next;
  }
  const event = (type, events = []) => ({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), type, mode: "demo",
    actor: "browser-demo", eventCount: events.length, events, note: "Browser-only synthetic interaction. No backend or provider calls." });
  function snapshot() {
    const report = structuredClone(base);
    report.resources.forEach(r => { r.review = state.reviews[r.key] || "pending"; });
    report.history = structuredClone(state.history);
    report.operations.jobs = structuredClone(state.jobs);
    report.operations.proposals = structuredClone(state.proposals);
    report.operations.storage = storage ? "Browser localStorage · demo only" : "Temporary browser memory · demo only";
    report.operations.storageWarning = warning;
    return report;
  }
  return { async request(path, body) {
    if (body === undefined) {
      if (path === "/api/session") return { mode: "static", identity: base.identity };
      if (["/api/report", "/api/export"].includes(path)) return snapshot();
      if (["/api/history", "/api/audit"].includes(path)) return structuredClone(state.history);
      if (path === "/api/jobs") return structuredClone(state.jobs);
      if (path === "/api/proposals") return structuredClone(state.proposals);
    } else if (path === "/api/review") {
      const resource = base.resources.find(r => r.key === body.key && r.candidate && !r.protected);
      if (!resource || !["pending", "reviewed", "dismissed"].includes(body.status)) throw new Error("Choose an eligible demo candidate and review status.");
      const entry = event("review", [{ provider: resource.provider, account: resource.account, name: resource.name,
        id: resource.id, type: `review-${body.status}`, fields: [] }]);
      commit({ ...state, reviews: { ...state.reviews, [body.key]: body.status }, history: [entry, ...state.history].slice(0, 50) });
      return snapshot();
    } else if (path === "/api/jobs" && body.mode === "demo") {
      const job = { id: crypto.randomUUID(), mode: "demo", type: "demo-refresh", status: "completed",
        createdAt: new Date().toISOString(), note: "Synthetic refresh completed locally; no worker was contacted." };
      commit({ ...state, jobs: [job, ...state.jobs].slice(0, 10), history: [event("demo-refreshed"), ...state.history].slice(0, 50) });
      return job;
    } else if (path === "/api/proposals") {
      const r = base.resources.find(r => r.key === body.key && r.candidate && !r.protected);
      if (!r) throw new Error("Choose an eligible demo candidate.");
      const proposal = { id: crypto.randomUUID(), key: r.key, mode: "demo", status: "draft", resourceName: r.name,
        body: `SYNTHETIC DEMO ONLY. Browser preview; no GitHub issue is created.\n\nReview ${r.name} (${r.provider}).\nOwner: ${r.owner}\n\n${JSON.stringify({ lifecycle: r.evidence, usage: r.usage, dependencies: r.dependencies, retention: r.retention }, null, 2)}\n\nVerify ownership, consumers and retention with a human. This is NOT deletion approval.`,
        createdAt: new Date().toISOString() };
      commit({ ...state, proposals: [proposal, ...state.proposals].slice(0, 20),
        history: [event("proposal-drafted"), ...state.history].slice(0, 50) });
      return proposal;
    }
    throw new Error("Unavailable in the GitHub Pages demo. Live scanning, OIDC, scheduling, database backups and publication require the separate backend.");
  } };
}
