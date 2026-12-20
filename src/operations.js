import { randomUUID, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { runJSON } from "./scanner.js";

export async function readWithRetries(run, command, args, wait = sleep, onRetry = () => {}) {
  const billable = command === "bq" || (command === "aws" && args[0] === "ce") || args.includes("post");
  for (let attempt = 1; ; attempt++) {
    try { return await run(command, args); }
    catch (error) {
      const transient = /Throttl|RequestLimitExceeded|ServiceUnavailable|timed out|ECONNRESET|ETIMEDOUT|TooManyRequests|429|503/.test(error.message);
      if (billable || !transient || attempt >= 3) throw error;
      onRetry(attempt, command);
      await wait(1000 * 2 ** (attempt - 1));
    }
  }
}
export function proposalBody(resource, scannedAt, mode = "live") {
  const record = { sourceMode: mode, provider: resource.provider, account: resource.account, region: resource.region, namespace: resource.namespace,
    id: resource.id, owner: resource.owner, lifecycle: resource.evidence, usage: resource.usage || { status: "unknown" },
    dependencies: resource.dependencies || { coverage: "Unknown" }, retention: resource.retention || { status: "unverified" },
    reportedCosts: resource.reportedCosts || [], scan: scannedAt };
  return `## Cleanup review proposal\n\n${mode === "demo" ? "SYNTHETIC DEMO ONLY. No real account has been queried.\n\n" : ""}This is an investigation ticket, NOT approval to delete infrastructure.\n\n### Evidence snapshot\n\n\`\`\`json\n${JSON.stringify(record, null, 2).replaceAll("`", "\\u0060")}\n\`\`\`\n\n### Human review\n\n- [ ] Verify ownership and infrastructure-as-code repository/path.\n- [ ] Inspect traffic, consumers and shared dependencies beyond this scan.\n- [ ] Verify backups, restore capability and legal retention.\n- [ ] Prepare and review an IaC plan in the owning repository.\n- [ ] Obtain the required change approval before applying anything.\n\nCloudTidy does not generate delete commands, edit IaC or apply changes.`;
}
export function createOperations({ config, store, getState, applyScan, isBusy, setBusy, scanner, run = runJSON, fetcher = fetch }) {
  const settings = config.operations;
  let closed = false, worker = null, workerError = null;
  for (const job of store.all("jobs")) {
    if (job.status === "running") {
      job.status = "failed"; job.error = "Interrupted by restart. External delivery, if any, must be reconciled manually.";
      store.put("jobs", job.id, job);
      store.audit({ type: "job-interrupted", actor: job.actor, events: [], eventCount: 0, job: job.id });
    }
    for (const proposal of store.all("proposals")) {
      if (proposal.status === "sending") {
        proposal.status = "uncertain"; store.put("proposals", proposal.id, proposal);
        store.audit({ type: "proposal-publication-interrupted", proposal: proposal.id, events: [], eventCount: 0,
          note: "Check GitHub before any manual retry; external delivery might already have succeeded." });
      }
    }
  }
  if (!store.get("settings", "schedule")) store.put("settings", "schedule", {
    minutes: settings.minutes, nextAt: settings.minutes ? Date.now() + settings.minutes * 60000 : null
  });
  async function alerts(job) {
    if (!settings.webhook) throw new Error("Slack is not configured.");
    const state = getState();
    if (state.report.mode !== "live") throw new Error("Synthetic reports are never sent to Slack.");
    const candidates = state.report.resources.filter(r => r.candidate && (state.reviews[job.keyFor(state.report, r)]
      || (r.provider === "aws" ? state.reviews[`${state.report.mode}:${r.account}:${r.region}:${r.id}`] : null) || "pending") !== "dismissed");
    const notices = candidates.map(r => ({ r, key: createHash("sha256").update(JSON.stringify([
      r.provider, r.account, r.region, r.namespace, r.id, r.tags["cloudtidy:expires-at"], r.pull?.number, r.reason
    ])).digest("hex") })).filter(item => !store.get("settings", `slack:${item.key}`));
    if (!notices.length) return { delivered: 0 };
    const batch = notices.slice(0, 20), id = randomUUID();
    for (const item of batch) store.put("settings", `slack:${item.key}`, { status: "sending", delivery: id });
    const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const text = `CloudTidy: ${batch.length} lifecycle candidates need human review. NOT deletion approval.\n` +
      batch.map(({ r }) => `${escape(r.provider)} / ${escape(r.account)}: ${escape(r.name).slice(0, 150)} · owner ${escape(r.owner).slice(0, 80)} · ${escape(r.reason)}`).join("\n");
    let response;
    try { response = await fetcher(settings.webhook, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }), redirect: "error", signal: AbortSignal.timeout(15000) }); }
    catch {
      for (const item of batch) store.put("settings", `slack:${item.key}`, { status: "uncertain", delivery: id });
      throw new Error("Slack delivery outcome is uncertain. Check the channel before any manual retry; automatic redelivery is disabled.");
    }
    if (!response.ok) {
      for (const item of batch) store.put("settings", `slack:${item.key}`, { status: "uncertain", delivery: id });
      throw new Error(`Slack rejected delivery (${response.status}). Reconcile manually; no automatic retry.`);
    }
    for (const item of batch) store.put("settings", `slack:${item.key}`, { status: "delivered", delivery: id });
    return { delivered: batch.length, remaining: notices.length - batch.length };
  }
  const jobs = () => store.all("jobs");
  function enqueue(mode, actor) {
    if (closed) throw new Error("Worker is unavailable; inspect service storage and restart after resolving the failure.");
    if (!["live", "demo"].includes(mode) || (mode === "live" && !config.live)) throw new Error("Invalid or disabled scan mode.");
    if (jobs().filter(j => ["queued", "running"].includes(j.status)).length >= 3) throw new Error("Scan queue is full.");
    const job = { id: randomUUID(), type: "scan", mode, actor, status: "queued", createdAt: new Date().toISOString() };
    store.put("jobs", job.id, job);
    store.audit({ type: "job-queued", actor, job: job.id, events: [], eventCount: 0, mode });
    drain();
    return job;
  }
  function drain() {
    if (worker || closed || isBusy()) return;
    const job = jobs().reverse().find(j => j.status === "queued");
    if (!job) return;
    setBusy(true);
    worker = (async () => {
      job.status = "running"; job.startedAt = new Date().toISOString();
      store.put("jobs", job.id, job);
      try {
        const deadline = Date.now() + 15 * 60000;
        const execute = (command, args) => {
          const timedRun = (command, args) => {
            if (Date.now() > deadline) throw new Error("Scan exceeded its 15-minute execution budget.");
            return run(command, args);
          };
          return readWithRetries(timedRun, command, args, sleep, (attempt, command) =>
            store.audit({ type: "read-retry", actor: job.actor, job: job.id, command, attempt, events: [], eventCount: 0 }));
        };
        const report = job.mode === "demo" ? await scanner.demo() : await scanner.live(config, execute);
        if (Date.now() > deadline) throw new Error("Scan exceeded its execution budget; previous report preserved.");
        await applyScan(report, job.actor);
        job.status = "completed";
        if (job.mode === "live" && settings.webhook) {
          try { job.alerts = await alerts({ keyFor: scanner.keyFor }); }
          catch (error) { job.alertError = error.message; store.audit({ type: "alert-failed", actor: job.actor, events: [], eventCount: 0, note: error.message }); }
        }
      } catch (error) {
        job.status = "failed"; job.error = `${error.message} Previous report preserved.`;
        store.audit({ type: "scan-failed", actor: job.actor, mode: job.mode, events: [], eventCount: 0, note: job.error });
      } finally {
        job.finishedAt = new Date().toISOString(); store.put("jobs", job.id, job); setBusy(false);
      }
    })().catch(error => {
      console.error("CloudTidy worker persistence failed:", error.message);
      workerError = "Worker halted after a persistence failure. Inspect storage and restart after resolving it.";
      closed = true;
      setBusy(false);
    }).finally(() => { worker = null; if (!closed) setImmediate(drain); });
  }
  const timer = setInterval(() => {
    if (closed) return;
    const schedule = store.get("settings", "schedule");
    if (config.live && schedule.minutes && schedule.nextAt <= Date.now()) {
      if (!jobs().some(j => ["running", "queued"].includes(j.status))) {
        enqueue("live", "scheduler");
        store.put("settings", "schedule", { ...schedule, nextAt: Date.now() + schedule.minutes * 60000 });
      }
    }
    drain();
  }, 1000);
  timer.unref();
  setImmediate(drain);
  return {
    enqueue, jobs, drain,
    healthy: () => !workerError,
    schedule(minutes, actor) {
      if (!Number.isInteger(minutes) || minutes < 0 || (minutes > 0 && (minutes < 5 || minutes > 10080)) || (minutes > 0 && !config.live))
        throw new Error("Schedule requires live mode and a 5–10080 minute interval; 0 disables it.");
      const value = { minutes, nextAt: minutes ? Date.now() + minutes * 60000 : null };
      store.put("settings", "schedule", value);
      store.audit({ type: "schedule-updated", actor, events: [], eventCount: 0, minutes });
      return value;
    },
    summary() { return { mode: settings.mode, slack: Boolean(settings.webhook), github: settings.github,
      schedule: store.get("settings", "schedule"), jobs: jobs().slice(0, 50), proposals: store.all("proposals").slice(0, 50),
      storage: "SQLite · transactional · durable audit", workerError,
      realValidation: "Real-account and cluster acceptance validation is pending." }; },
    draft(resource, key, actor) {
      const state = getState();
      if (store.all("proposals").some(p => p.key === key && ["sending", "uncertain", "published"].includes(p.status)))
        throw new Error("Reconcile the existing GitHub proposal before drafting another for this resource.");
      const body = proposalBody(resource, state.report.scannedAt, state.report.mode);
      if (body.length > 60000) throw new Error("Proposal evidence exceeds the GitHub issue limit. Narrow inventory scope before drafting.");
      const proposal = { id: randomUUID(), key, createdAt: new Date().toISOString(), actor, mode: state.report.mode,
        scan: state.report.scannedAt, repository: resource.repository, resourceName: resource.name,
        title: `CloudTidy: review ${resource.name}`.replaceAll(/[\r\n]/g, " ").slice(0, 200),
        body, status: "draft" };
      store.put("proposals", proposal.id, proposal);
      store.audit({ type: "proposal-drafted", actor, proposal: proposal.id, events: [], eventCount: 0, mode: proposal.mode });
      return proposal;
    },
    async publish(id, actor, approved) {
      const proposal = store.get("proposals", id), state = getState();
      if (!proposal || proposal.status !== "draft" || !approved || !settings.github || proposal.mode !== "live"
        || state.report.mode !== "live" || proposal.scan !== state.report.scannedAt || !config.repositories.includes(proposal.repository))
        throw new Error("Publication requires a fresh live proposal, configured allowlisted repository and explicit human approval.");
      const resource = state.report.resources.find(r => scanner.keyFor(state.report, r) === proposal.key);
      if (!resource?.candidate || resource.protected || state.reviews[proposal.key] !== "reviewed")
        throw new Error("Candidate must still be eligible and explicitly reviewed.");
      proposal.status = "sending"; proposal.approvedBy = actor;
      store.put("proposals", id, proposal);
      try {
        const result = await run("gh", ["api", `repos/${proposal.repository}/issues`, "--hostname", "github.com", "--method", "POST",
          "-f", `title=${proposal.title}`, "-f", `body=${proposal.body}`]);
        const url = new URL(result.html_url);
        if (url.origin !== "https://github.com" || !url.pathname.startsWith(`/${proposal.repository}/issues/`) || !Number.isInteger(result.number))
          throw new Error("GitHub returned an invalid issue identity.");
        proposal.status = "published"; proposal.url = url.href;
      } catch {
        proposal.status = "uncertain"; store.put("proposals", id, proposal);
        store.audit({ type: "proposal-publication-uncertain", actor, proposal: id, events: [], eventCount: 0 });
        throw new Error("GitHub publication outcome is uncertain. Inspect the repository before creating another proposal; automatic retry is disabled.");
      }
      store.put("proposals", id, proposal);
      store.audit({ type: "proposal-published", actor, proposal: id, url: proposal.url, events: [], eventCount: 0 });
      return proposal;
    },
    async close() { closed = true; clearInterval(timer); if (worker) await worker; }
  };
}
