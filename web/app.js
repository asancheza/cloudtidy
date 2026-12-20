const $ = id => document.getElementById(id);
const staticDemo = document.querySelector('meta[name="cloudtidy-deployment"]')?.content === "static";
let demoClient;
let report, view = "overview", selected = null, working = false;
const titles = { overview: "Overview", opportunities: "Opportunities", findings: "Configuration findings", inventory: "Resource inventory", billing: "Reported spend", history: "Activity history", integrations: "Integrations", operations: "Operations & proposals" };
const headings = {
  overview: ["A cleaner cloud starts here.", "Find forgotten infrastructure. Understand the evidence. Review with confidence."],
  opportunities: ["Less waste. Clear next steps.", "Lifecycle-backed candidates, ready for a human review."],
  findings: ["Useful signals. No assumptions.", "Unassociated IPs, missing target groups and unlimited log retention are review signals, not deletion approval."],
  inventory: ["Know what is running.", "Every scanned resource, including protected resources and uncertain lifecycle."],
  billing: ["Spend, without guesswork.", "Provider-reported costs stay separate from cleanup estimates and currencies are never combined."],
  history: ["A record of what changed.", "Successful scans and review decisions, persisted locally."],
  integrations: ["Connected, not in control.", "Read-only inventory. Credentials stay off the browser."],
  operations: ["Review. Record. Follow through.", "Durable jobs, scheduled scans, backups and human-approved investigation proposals."]
};
const currency = value => value === null ? "Unknown" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
const labels = { pending: "Pending review", reviewed: "Reviewed", dismissed: "Dismissed" };
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function showError(error) { $("error").textContent = error.message; $("error").hidden = false; }
async function request(path, body) {
  if (staticDemo) {
    demoClient ??= import("./demo-client.js").then(module => module.createDemoClient(new URL("./demo.json", location.href)));
    return (await demoClient).request(path, body);
  }
  const response = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}
const providerName = id => report.configuration.availableProviders.find(p => p.id === id)?.label || id;
function visibleResources() { return report.resources.filter(r => $("provider-filter").value === "all" || r.provider === $("provider-filter").value); }
function activeCandidates() { return visibleResources().filter(r => r.candidate && r.review !== "dismissed"); }
function render() {
  if (!report) return;
  const providers = $("provider-filter"), previousProvider = providers.value;
  providers.replaceChildren(new Option("All providers", "all"));
  report.configuration.availableProviders.forEach(provider => providers.append(new Option(provider.label, provider.id)));
  providers.value = [...providers.options].some(option => option.value === previousProvider) ? previousProvider : "all";
  $("page-title").textContent = titles[view];
  $("heading").textContent = headings[view][0];
  $("subtitle").textContent = staticDemo && view === "operations"
    ? "Browser-only demo interactions. Scheduled scans, OIDC, database backups and publication require the separate backend." : headings[view][1];
  $("overview").hidden = view !== "overview";
  $("integrations").hidden = view !== "integrations";
  $("resource-section").hidden = ["integrations", "billing", "history", "operations"].includes(view);
  $("billing-view").hidden = view !== "billing";
  $("history-view").hidden = view !== "history";
  $("operations-view").hidden = view !== "operations";
  document.querySelectorAll("[data-view]").forEach(b => { b.classList.toggle("active", b.dataset.view === view); b.setAttribute("aria-current", b.dataset.view === view ? "page" : "false"); });
  $("notice").textContent = staticDemo
    ? "GITHUB PAGES DEMO · Synthetic data only. Reviews and drafts stay in your browser. No cloud, cluster, billing or GitHub APIs are called."
    : report.mode === "demo"
    ? "DEMO WORKSPACE · Synthetic data only. No cloud, cluster, GitHub or billing account has been queried."
    : "LIVE INVENTORY · Explicitly configured scopes only. Cleanup costs are estimates; provider spend is shown separately. No infrastructure changes permitted.";
  $("footer-mode").textContent = staticDemo ? "GitHub Pages · browser-only demo" : `${report.mode === "demo" ? "Demo" : "Live"} data · ${report.operations.mode} mode`;
  const candidates = activeCandidates();
  const known = candidates.filter(r => r.estimatedMonthlyCost !== null);
  $("savings").textContent = known.length ? currency(known.reduce((sum, r) => sum + r.estimatedMonthlyCost, 0)) : "Unknown";
  $("cost-note").textContent = `${candidates.length - known.length} unknown cost${candidates.length - known.length === 1 ? "" : "s"} · not realized savings`;
  $("opportunity-count").textContent = candidates.length;
  $("nav-count").textContent = candidates.length;
  $("findings-count").textContent = visibleResources().filter(r => r.findings?.length).length;
  $("resource-count").textContent = visibleResources().length;
  $("region-count").textContent = `Across ${new Set(visibleResources().map(r => `${r.provider}/${r.account}`)).size} account / cluster scopes`;
  $("reviewed-count").textContent = candidates.filter(r => r.review === "reviewed").length;
  $("last-scan").textContent = `Last scan ${new Date(report.scannedAt).toLocaleString()}`;
  const types = $("type-filter"), previousType = types.value;
  types.replaceChildren(new Option("All resource types", "all"));
  report.configuration.availableServices.filter(s => $("provider-filter").value === "all" || s.provider === $("provider-filter").value).forEach(service => types.append(new Option(service.label, service.id)));
  types.value = [...types.options].some(option => option.value === previousType) ? previousType : "all";
  const coverage = $("coverage-grid"); coverage.replaceChildren();
  $("coverage-note").textContent = report.coverage ? (report.mode === "demo" ? "Synthetic coverage · no provider calls" : "Last successful scan · zero is an inspected empty inventory") : "Older report · run a scan to refresh coverage";
  for (const provider of report.configuration.availableProviders) {
    const entries = (report.coverage || []).filter(entry => (entry.provider || "aws") === provider.id);
    const card = el("button", "coverage-card provider-card");
    card.classList.toggle("selected", $("provider-filter").value === provider.id);
    const header = el("div"); header.append(el("strong", "", provider.label), el("span", "purple", entries.length ? String(entries.reduce((sum, entry) => sum + entry.count, 0)) : "—"));
    card.append(header, el("small", "", `${new Set(entries.map(e => e.service)).size} resource types`),
      el("p", "", entries.length ? `${report.mode === "demo" ? "Demo" : "Scanned"} · ${new Set(entries.map(e => e.account || report.account)).size} scopes` : "Not scanned in this report"));
    card.addEventListener("click", () => { $("provider-filter").value = $("provider-filter").value === provider.id ? "all" : provider.id; $("type-filter").value = "all"; render(); });
    coverage.append(card);
  }
  const typeCoverage = $("type-coverage-grid"); typeCoverage.replaceChildren();
  for (const service of report.configuration.availableServices.filter(s => $("provider-filter").value === "all" || s.provider === $("provider-filter").value)) {
    const entries = (report.coverage || []).filter(entry => entry.service === service.id);
    const card = el("div", "coverage-card");
    const label = el("strong", "", service.id), count = el("span", entries.length ? "purple" : "muted", entries.length ? String(entries.reduce((sum, entry) => sum + entry.count, 0)) : "—");
    const header = el("div"); header.append(label, count);
    card.append(header, el("small", "", service.label), el("p", "", entries.length ? `${report.mode === "demo" ? "Demo" : "Scanned"} · ${entries.length} regions` : "Not scanned in this report"));
    typeCoverage.append(card);
  }
  const bars = $("cost-bars"); bars.replaceChildren();
  const grouped = new Map();
  known.forEach(r => grouped.set(r.region, (grouped.get(r.region) || 0) + r.estimatedMonthlyCost));
  const max = Math.max(1, ...grouped.values());
  for (const [region, value] of [...grouped].sort((a, b) => b[1] - a[1])) {
    const row = el("div", "cost-row"), label = el("div", "cost-label");
    label.append(el("span", "", region), el("strong", "", currency(value)));
    const track = el("div", "bar-track"), fill = el("div", "bar-fill");
    // Width is derived only from numeric report data, never untrusted CSS.
    fill.style.width = `${value / max * 100}%`;
    track.append(fill); row.append(label, track); bars.append(row);
  }
  if (!grouped.size) bars.append(el("p", "muted", "No known estimates for active candidates."));
  renderIntegrations(); renderBilling(); renderHistory(); renderOperations();
  const canReview = report.identity?.role !== "viewer";
  $("scan").disabled = working || !canReview;
  $("live-scan").disabled = staticDemo || !report.configuration.live || working || !canReview;
  $("demo-scan").disabled = working || !canReview;
  $("live-description").textContent = staticDemo ? "Unavailable on GitHub Pages. Real scanning requires the separate backend."
    : report.configuration.live ? "Reads inventory and tagged PR lifecycle with your local credentials." : "Set CLOUDTIDY_LIVE=1 and restart to enable. See Integrations.";
  if (staticDemo && !working) $("scan").textContent = "↻ Refresh demo";
  renderRows();
}
function renderIntegrations() {
  const cards = $("integration-cards"); cards.replaceChildren();
  const config = report.configuration;
  const scopes = {
    aws: `Regions: ${config.regions.join(", ")}. Services: ${config.services.join(", ")}.`,
    azure: `Subscriptions: ${config.azureSubscriptions.join(", ") || "Not configured"}. Services: ${config.azureServices.join(", ")}.`,
    gcp: `Projects: ${config.gcpProjects.join(", ") || "Not configured"}. Services: ${config.gcpServices.join(", ")}.`,
    kubernetes: `Contexts: ${config.kubeContexts.join(", ") || "Not configured"}. Namespaces: ${config.kubeNamespaces.join(", ") || "Not configured"}. Flavor: ${config.kubeFlavor}.`
  };
  for (const provider of config.availableProviders) {
    const card = el("article", "integration-card");
    const configured = config.providers.includes(provider.id);
    card.append(el("span", `provider ${provider.id}`, provider.id.toUpperCase()), el("h2", "", provider.label),
      el("p", "", scopes[provider.id]),
      el("span", "pill", staticDemo ? "Synthetic sample · not connected" : !configured ? "Not selected" : config.live ? "Selected · credentials verified on scan" : "Selected · live mode disabled"),
      el("p", "footnote", staticDemo ? "Demo metadata only. GitHub Pages does not connect to accounts or clusters."
        : "Configuration is not proof of a successful scan. See provider coverage in the last report."));
    cards.append(card);
  }
  const github = el("article", "integration-card");
  github.append(el("span", "provider github", "GH"), el("h2", "", "GitHub"),
    el("p", "", config.repositories.join(", ") || "No repository allowlist configured."),
    el("span", "pill", config.repositories.length ? "Allowlist configured · verified on scan" : "No PR lifecycle queries"),
    el("p", "footnote", staticDemo ? "Drafts stay in your browser. No GitHub API calls or publications."
      : "PR lifecycle reads are separate from optional, explicitly approved GitHub investigation issues."));
  cards.append(github);
}
function renderBilling() {
  const billing = report.billing;
  $("billing-note").textContent = billing?.note || "No billing data in this report. Configure optional CLOUDTIDY_BILLING queries for a live scan.";
  const cards = $("billing-cards"); cards.replaceChildren();
  const summaries = (billing?.summaries || []).filter(summary => $("provider-filter").value === "all" || summary.provider === $("provider-filter").value);
  if (!summaries.length) cards.append(el("p", "muted", "No reported spend for this selection. Unknown spend is not zero."));
  for (const summary of summaries) {
    const card = el("article", "integration-card");
    card.append(el("h2", "", `${providerName(summary.provider)} · ${summary.account}`), el("p", "", `${summary.start} → ${summary.end} (end exclusive)`),
      el("span", "pill", report.mode === "demo" ? "Synthetic amounts" : summary.source));
    const table = el("table"), head = el("thead"), header = el("tr");
    header.append(el("th", "", "Service"), el("th", "", "Reported amount")); head.append(header);
    const body = el("tbody");
    for (const row of summary.rows) {
      const line = el("tr");
      line.append(el("td", "", row.service), el("td", "money", `${row.amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${row.currency}`)); body.append(line);
    }
    table.append(head, body); card.append(table);
    if (!summary.rows.length) card.append(el("p", "muted", "Provider returned no rows. No spend total established."));
    card.append(el("p", "footnote", summary.note)); cards.append(card);
  }
}
function renderHistory() {
  const history = $("history-list"); history.replaceChildren();
  if (!report.history?.length) history.append(el("p", "muted", "No activity recorded yet. Run a scan or review a candidate."));
  for (const entry of report.history || []) {
    const details = el("details", "history-entry"), summary = el("summary");
    summary.append(el("strong", "", entry.type === "scan" ? "Inventory scan" : entry.type.replaceAll("-", " ")),
      el("span", "muted", `${entry.mode || "operations"} · ${new Date(entry.timestamp).toLocaleString()} · ${entry.eventCount} changes${entry.actor ? ` · ${entry.actor}` : ""}`));
    details.append(summary);
    const events = el("ul", "evidence-list");
    for (const event of entry.events) events.append(el("li", "", `${event.provider} / ${event.account} · ${event.name}: ${event.type}${event.fields?.length ? ` (${event.fields.join(", ")})` : ""}`));
    details.append(events);
    if (entry.note) details.append(el("p", "footnote", entry.note));
    if (entry.truncated) details.append(el("p", "footnote", "Only the first 100 changes are retained for this scan."));
    history.append(details);
  }
}
function renderOperations() {
    const ops = report.operations;
    const admin = report.identity?.role === "admin";
    $("identity").textContent = `${ops.mode} · ${report.identity?.role || "viewer"}`;
    $("workspace-label").textContent = staticDemo ? "Demo workspace" : ops.mode === "internal" ? "Organization workspace" : "Personal workspace";
    $("workspace-mode").textContent = staticDemo ? "GitHub Pages" : ops.mode === "internal" ? "Internal workspace" : "Local workspace";
    $("storage-status").textContent = ops.storage;
    $("operations-status").textContent = staticDemo
      ? `Static demo only. No real jobs, Slack delivery, GitHub publication, OIDC or database backups. ${ops.storageWarning || "Demo preferences are stored only in this browser."}`
      : `${ops.workerError || ops.realValidation} Slack: ${ops.slack ? "configured; live scan notifications enabled" : "not configured"}. GitHub publication: ${ops.github ? "configured; explicit approval required" : "disabled"}. OIDC: ${ops.mode === "internal" ? "required for this organization" : "not configured in local mode"}.`;
    if (document.activeElement !== $("schedule-minutes")) $("schedule-minutes").value = ops.schedule.minutes;
    $("save-schedule").disabled = staticDemo || !admin || working;
    $("backup").disabled = staticDemo || !admin || working;
    $("schedule-minutes").disabled = staticDemo;
    const jobs = $("job-list"); jobs.replaceChildren();
    if (!ops.jobs.length) jobs.append(el("p", "muted", "No queued scans yet."));
    for (const job of ops.jobs) {
      const card = el("article", "operation-card");
      card.append(el("strong", "", `${job.mode} scan · ${job.status}`), el("p", "muted", `${job.id} · ${new Date(job.createdAt).toLocaleString()}`));
      if (job.error || job.alertError) card.append(el("p", "error-text", job.error || job.alertError));
      if (job.alerts) card.append(el("p", "", `${job.alerts.delivered} Slack notices delivered; ${job.alerts.remaining || 0} remain for later scans.`));
      jobs.append(card);
    }
    const proposals = $("proposal-list"); proposals.replaceChildren();
    if (!ops.proposals.length) proposals.append(el("p", "muted", "No proposals drafted. Open an eligible resource to create an investigation draft."));
    for (const proposal of ops.proposals) {
      const card = el("details", "operation-card");
      card.append(el("summary", "", `${proposal.resourceName} · ${proposal.status} · ${proposal.mode}`),
        el("pre", "proposal-body", proposal.body));
      if (proposal.url) {
        const url = new URL(proposal.url);
        if (url.origin === "https://github.com") { const link = el("a", "button", "View GitHub issue"); link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer"; card.append(link); }
      }
      if (proposal.status === "draft") {
        const label = el("label", "approval"), checkbox = document.createElement("input"); checkbox.type = "checkbox";
        label.append(checkbox, document.createTextNode("I approve publishing this investigation ticket; this does NOT approve deletion."));
        const publish = el("button", "", "Publish GitHub investigation issue");
        const eligible = admin && ops.github && proposal.mode === "live" && !working;
        publish.disabled = true;
        checkbox.disabled = !eligible;
        checkbox.addEventListener("change", () => { publish.disabled = !eligible || !checkbox.checked; });
        publish.addEventListener("click", () => operation("/api/proposals/publish", { id: proposal.id, approved: checkbox.checked }));
        card.append(label, publish);
        if (!eligible) card.append(el("p", "footnote", "Publication disabled: requires admin, a live proposal and configured GitHub integration."));
      }
      proposals.append(card);
    }
  }
async function operation(path, body) {
    working = true; $("error").hidden = true; render();
    try {
      const result = await request(path, body);
      report = await request("/api/report"); render();
      if (path === "/api/backup") $("operations-feedback").textContent = `Backup created: ${result.name}. Encrypt and copy it to your approved backup destination.`;
      if (path === "/api/proposals") { $("detail").close(); view = "operations"; render(); }
    } catch (error) { showError(error); }
    finally { working = false; render(); }
  }
function renderRows() {
  const query = $("search").value.trim().toLowerCase(), type = $("type-filter").value, status = $("status-filter").value;
  const resources = visibleResources().filter(r => (view === "inventory" || (view === "findings" ? r.findings?.length : r.candidate))
    && (type === "all" || r.kind === type) && (status === "all" || r.review === status)
    && [r.name, r.id, r.owner, r.repository, r.region, r.account, r.cluster, r.namespace, r.provider, r.reason, ...(r.findings || [])].join(" ").toLowerCase().includes(query));
  $("table-title").textContent = view === "inventory" ? "All scanned resources" : view === "findings" ? "Configuration signals to review" : "Opportunities worth a closer look";
  $("result-count").textContent = `${resources.length} resources`;
  const body = $("resources"); body.replaceChildren();
  $("empty").hidden = resources.length !== 0;
  $("empty-message").textContent = report.resources.length ? "No results for this view and filters. Protected resources appear in inventory." : "The scan returned no resources in the configured regions.";
  for (const r of resources) {
    const row = el("tr"), name = el("td"), button = el("button", "resource-button");
    const text = el("span", "resource-name", r.name); text.append(el("small", "", `${r.provider.toUpperCase()} · ${r.kind} · ${r.id}`));
    button.append(el("span", "resource-icon", r.kind === "EBS" ? "▤" : "◇"), text);
    button.addEventListener("click", () => openDetail(r.key)); name.append(button);
    const owner = el("td"), ownerContent = el("span", "owner");
    ownerContent.append(el("span", "owner-avatar", r.owner.slice(0, 1)), document.createTextNode(r.owner)); owner.append(ownerContent);
    const review = el("td"), badge = el("span", `review ${r.review}`, r.candidate ? labels[r.review] : r.protected ? "Protected" : "Not a candidate");
    badge.prepend(el("span", "review-dot")); review.append(badge);
    const signal = el("td", "signal", view === "findings" ? r.findings[0] : r.reason);
    signal.title = signal.textContent;
    row.append(name, signal, owner, el("td", "muted", r.region), el("td", "money", currency(r.estimatedMonthlyCost)), review);
    body.append(row);
  }
}
function openDetail(key) {
  selected = key;
  const r = report.resources.find(resource => resource.key === key);
  if (!r) return;
  const content = $("detail-content"); content.replaceChildren();
  content.append(el("h1", "", r.name), el("p", "", `${r.kind} · ${r.id}`));
  const metadata = el("dl", "detail-meta");
  for (const [label, value] of [["Provider", providerName(r.provider)], ["Account / context", r.account], ["Owner", r.owner], ["State", r.state], ["Region / context", r.region], ["Namespace", r.namespace || "Not applicable"], ["Expires at", r.tags["cloudtidy:expires-at"] || "Not specified"], ["Estimated monthly cost (USD)", currency(r.estimatedMonthlyCost)], ["Repository", r.repository || "Unverified"], ["Review", r.candidate ? labels[r.review] : "Not eligible"]]) {
    const item = el("div"); item.append(el("dt", "", label), el("dd", "", value)); metadata.append(item);
  }
  content.append(metadata, el("h2", "", "Lifecycle evidence"));
  if (r.details && Object.keys(r.details).length) {
    const details = el("dl", "detail-meta");
    for (const [label, value] of Object.entries(r.details)) {
      const item = el("div"); item.append(el("dt", "", label), el("dd", "", value)); details.append(item);
    }
    content.insertBefore(details, content.lastChild);
  }
  const evidence = el("ul", "evidence-list");
  [...r.evidence, r.githubNote].forEach(line => evidence.append(el("li", "", line))); content.append(evidence);
  if (r.pull?.url) {
    const link = el("a", "button", `View PR #${r.pull.number} ↗`);
    const url = new URL(r.pull.url);
    if (url.protocol === "https:" && url.hostname === "github.com") { link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer"; content.append(link); }
  }
  content.append(el("h2", "", "Cost assumptions"), el("p", "", r.costBasis), el("h2", "", r.risk));
  content.append(el("h2", "", "Usage, dependencies & retention"));
  for (const [label, value] of [["Readiness", r.readiness], ["Usage", r.usage], ["Dependencies", r.dependencies], ["Retention", r.retention], ["Reported resource costs (not savings)", r.reportedCosts]]) {
    content.append(el("h3", "", label), el("pre", "proposal-body", value ? JSON.stringify(value, null, 2) : "Unknown / not collected"));
  }
  const steps = el("ol", "evidence-list"); r.nextSteps.forEach(step => steps.append(el("li", "", step))); content.append(steps);
  if (r.candidate) {
    const actions = el("div", "review-actions");
    for (const [status, label] of [["reviewed", "✓ Mark reviewed"], ["dismissed", "Dismiss candidate"], ["pending", "Reset review"]]) {
      const button = el("button", status === "reviewed" ? "primary" : "", label);
      button.disabled = working || r.review === status || report.identity?.role === "viewer";
      button.addEventListener("click", () => updateReview(key, status)); actions.append(button);
    }
    content.append(actions, el("p", "footnote", staticDemo
      ? "Demo review status stays in this browser. No infrastructure, backend or GitHub changes."
      : "Review status is saved locally. It does not approve deletion or open a PR."));
    const draft = el("button", "", "Draft investigation proposal");
    draft.disabled = working || report.identity?.role === "viewer";
    draft.addEventListener("click", () => operation("/api/proposals", { key }));
    content.append(draft);
  }
  if (!$("detail").open) $("detail").showModal();
}
async function updateReview(key, status) {
  working = true; openDetail(key); $("error").hidden = true;
  try { report = await request("/api/review", { key, status }); }
  catch (error) { $("detail").close(); showError(error); }
  finally { working = false; render(); if ($("detail").open) openDetail(key); }
}
async function runScan(mode) {
  $("scan-dialog").close(); $("error").hidden = true; working = true;
  $("scan").disabled = true; $("scan").textContent = staticDemo ? "Refreshing…" : "Scanning…";
  try {
    await request("/api/jobs", { mode });
    report = await request("/api/report"); view = staticDemo ? "overview" : "operations"; render();
  }
  catch (error) { showError(error); }
  finally { working = false; $("scan").disabled = false; $("scan").textContent = "↻ Run scan"; render(); }
}
document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => {
  view = button.dataset.view; $("search").value = ""; $("type-filter").value = "all"; $("status-filter").value = "all"; render();
}));
["search", "type-filter", "status-filter"].forEach(id => $(id).addEventListener(id === "search" ? "input" : "change", renderRows));
$("provider-filter").addEventListener("change", () => { $("type-filter").value = "all"; render(); });
$("scan").addEventListener("click", () => $("scan-dialog").showModal());
$("demo-scan").addEventListener("click", () => runScan("demo"));
$("live-scan").addEventListener("click", () => runScan("live"));
$("close-scan").addEventListener("click", () => $("scan-dialog").close());
$("close-detail").addEventListener("click", () => { $("detail").close(); selected = null; });
$("save-schedule").addEventListener("click", () => operation("/api/schedule", { minutes: Number($("schedule-minutes").value) }));
$("backup").addEventListener("click", () => operation("/api/backup", {}));
$("sign-out").addEventListener("click", async () => {
  try { await request("/auth/logout", {}); location.reload(); } catch (error) { showError(error); }
});
if (staticDemo) {
  for (const [id, path, filename] of [["export-report", "/api/export", "cloudtidy-demo-report.json"], ["audit-report", "/api/audit", "cloudtidy-demo-audit.json"]]) {
    $(id).addEventListener("click", async event => {
      event.preventDefault();
      try {
        const data = await request(path);
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (error) { showError(error); }
    });
  }
}
$("theme").addEventListener("click", () => {
  const theme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  $("theme").setAttribute("aria-label", `Toggle ${theme === "light" ? "dark" : "light"} theme`);
  try { localStorage.setItem("cloudtidy-theme", theme); } catch (error) { showError(new Error("Theme changed, but this browser could not save the preference.")); }
});
try { document.documentElement.dataset.theme = localStorage.getItem("cloudtidy-theme") === "light" ? "light" : "dark"; }
catch (error) { showError(new Error("Could not load theme preference. Using dark theme for this tab.")); }
request("/api/session").then(async session => {
  $("sign-in").hidden = session.mode !== "internal" || Boolean(session.identity);
  $("sign-out").hidden = session.mode !== "internal" || !session.identity;
  if (!session.identity) { $("identity").textContent = "Sign-in required"; $("scan").disabled = true; throw new Error("Sign in to access your organization's inventory."); }
  report = await request("/api/report"); render();
}).catch(showError);
setInterval(async () => {
  if (!report || working || document.hidden || (!report.busy && !report.operations.schedule.minutes
    && !report.operations.jobs.some(job => ["queued", "running"].includes(job.status)))) return;
  try { report = await request("/api/report"); render(); }
  catch (error) { showError(error); }
}, 1500);
