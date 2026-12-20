import { mkdir, readFile, readdir, writeFile, copyFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { demoReport, configuration, PROVIDERS, ALL_SERVICES } from "../src/scanner.js";

const root = fileURLToPath(new URL("../", import.meta.url));
export const pageFiles = ["index.html", "landing.css", "landing.js", "linear-theme.css", "InterVariable.woff2", "Inter-LICENSE.txt", "demo.html", "app.js", "style.css", "demo-client.js", "demo.json", "NOTICE.txt", ".nojekyll"];

export function pagesReport() {
  // Never read process.env, .data, credentials or a running backend for public data.
  const config = configuration({});
  const report = demoReport();
  return { ...report, resources: report.resources.map(r => ({ ...r,
    key: JSON.stringify([report.mode, r.provider, r.account, r.region, r.namespace || "", r.id]), review: "pending" })),
    configuration: { live: false, availableProviders: PROVIDERS, availableServices: ALL_SERVICES,
      providers: PROVIDERS.map(p => p.id), regions: ["us-east-1", "eu-west-1"], services: config.services,
      repositories: [], azureSubscriptions: ["azure-demo"], azureServices: config.azureServices,
      gcpProjects: ["gcp-demo"], gcpServices: config.gcpServices,
      kubeContexts: ["rosa-demo", "aro-demo"], kubeNamespaces: ["preview-checkout"], kubeFlavor: "openshift",
      kubeServices: ALL_SERVICES.filter(s => s.provider === "kubernetes").map(s => s.id), billingProviders: [] },
    identity: { subject: "browser-demo", role: "demo" }, busy: false, history: [],
    operations: { mode: "static", slack: false, github: false, schedule: { minutes: 0, nextAt: null },
      jobs: [], proposals: [], storage: "Browser-only synthetic demo", realValidation: "No real accounts or clusters are connected." } };
}

export async function buildPages(destination = join(root, "dist")) {
  await mkdir(destination, { recursive: true });
  const unexpected = (await readdir(destination)).filter(name => !pageFiles.includes(name));
  if (unexpected.length) throw new Error("Static output contains unexpected files. Choose an empty output directory; nothing was deleted.");
  const versions = {};
  for (const name of ["app.js", "style.css", "landing.css", "landing.js", "linear-theme.css"])
    versions[name] = createHash("sha256").update(await readFile(join(root, "web", name))).digest("hex").slice(0, 12);
  const versionAssets = html => html.replace(/\b(href|src|data-src)="\.\/([^"?]+)"/g,
    (match, attribute, name) => versions[name] ? `${attribute}="./${name}?v=${versions[name]}"` : match);
  let html = await readFile(join(root, "web/index.html"), "utf8");
  html = html.replace("</head>", `  <meta name="cloudtidy-deployment" content="static">
  <link rel="stylesheet" href="./linear-theme.css">
  <meta name="description" content="Explore CloudTidy: a Linear-inspired multicloud hygiene demo. Synthetic data only.">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'self'; form-action 'none'">
</head>`);
  html = html.replaceAll('href="/', 'href="./').replaceAll('src="/', 'src="./')
    .replace('href="./api/export"', 'href="./demo.json" download="cloudtidy-static-demo.json"')
    .replace('href="./api/audit"', 'href="./demo.json" download="cloudtidy-static-demo.json"')
    .replace('class="setup"', 'class="setup" hidden')
    .replace("Durable activity history", "Browser demo activity")
    .replace("Latest 50 events shown. Full audit is retained in SQLite and paginated through /api/audit. Failed scans are recorded without replacing the inventory. Inventory changes do not prove deletion.",
      "These are browser-only demo interactions, not server audit records. No real inventory is read or changed.")
    .replace("Internal service controls", "Static demo controls")
    .replace("Background jobs", "Demo refreshes")
    .replace("Run scan", "Refresh demo")
    .replace("Requires explicit local configuration.", "Unavailable on GitHub Pages; live scanning needs the separate backend.")
    .replace("Live scans replace the inventory only after every configured API call succeeds.", "GitHub Pages hosts static files only. This demo never calls cloud, cluster, billing or GitHub APIs.")
    .replace("Choose a data source. Neither option changes infrastructure. Optional billing queries may incur charges.",
      "Refresh the synthetic dataset in this browser. No infrastructure or API calls.")
    .replace("Set CLOUDTIDY_LIVE=1", "Live scanning requires the backend")
    .replace('href="./auth/login"', 'href="#"')
    .replace('id="schedule-minutes" type="number"', 'id="schedule-minutes" disabled type="number"')
    .replace('id="save-schedule"', 'id="save-schedule" disabled')
    .replace('id="backup"', 'id="backup" disabled')
    .replace('id="live-scan"', 'id="live-scan" disabled')
    .replace('class="brand" href="./"', 'class="brand" href="./" target="_top" title="About CloudTidy"')
    .replace("Demo proposals cannot be published.", "Demo drafts stay in this browser. GitHub Pages cannot publish issues, run jobs, create database backups or authenticate with OIDC.")
    .replace("No infrastructure changes performed</span>", 'No infrastructure changes performed</span><a href="./NOTICE.txt">Design attribution</a>');
  if (!html.includes('content="static"') || /(?:href|src)="\//.test(html)) throw new Error("Static HTML must use project-relative assets and explicit demo mode.");
  html = versionAssets(html);
  versions["demo.html"] = createHash("sha256").update(html).digest("hex").slice(0, 12);
  await writeFile(join(destination, "demo.html"), html);
  const report = pagesReport();
  const landing = (await readFile(join(root, "web/landing.html"), "utf8"))
    .replaceAll("{{PROVIDER_COUNT}}", String(PROVIDERS.length))
    .replaceAll("{{SERVICE_COUNT}}", String(ALL_SERVICES.length))
    .replaceAll("{{RESOURCE_COUNT}}", String(report.resources.length));
  if (/(?:href|src)="\//.test(landing) || /\{\{[A-Z_]+\}\}/.test(landing)) throw new Error("Landing page must use project-relative assets and resolved coverage counts.");
  await writeFile(join(destination, "index.html"), versionAssets(landing));
  for (const name of ["app.js", "style.css", "demo-client.js", "landing.css", "landing.js", "linear-theme.css", "InterVariable.woff2", "Inter-LICENSE.txt"]) await copyFile(join(root, "web", name), join(destination, name));
  await writeFile(join(destination, "demo.json"), JSON.stringify(report));
  await copyFile(join(root, "NOTICE"), join(destination, "NOTICE.txt"));
  await writeFile(join(destination, ".nojekyll"), "");
  return destination;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`Static CloudTidy demo built: ${await buildPages()}`);
}
