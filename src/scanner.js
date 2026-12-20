import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inventory, SERVICES } from "./aws-inventory.js";
import { AZURE_SERVICES, azureInventory } from "./azure-inventory.js";
import { GCP_SERVICES, gcpInventory } from "./gcp-inventory.js";
import { KUBE_SERVICES, kubernetesInventory } from "./kubernetes-inventory.js";
import { lifecycleMetadata } from "./metadata.js";
import { queryBilling } from "./billing.js";
import { operationsConfiguration } from "./operations-config.js";
import { enrichEvidence } from "./evidence.js";
import { resourceCosts } from "./resource-costs.js";

export const PROVIDERS = [
  { id: "aws", label: "Amazon Web Services" }, { id: "azure", label: "Microsoft Azure" },
  { id: "gcp", label: "Google Cloud" }, { id: "kubernetes", label: "Kubernetes / OpenShift" }
];
export const ALL_SERVICES = [
  ...SERVICES.map(s => ({ ...s, provider: "aws" })), ...AZURE_SERVICES.map(s => ({ id: s.id, label: s.label, provider: "azure" })),
  ...GCP_SERVICES.map(s => ({ id: s.id, label: s.label, provider: "gcp" })), ...KUBE_SERVICES.map(s => ({ id: s.id, label: s.label, provider: "kubernetes" }))
];

const execute = promisify(execFile);
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function expirationTime(value) {
  if (typeof value !== "string") return NaN;
  const match = timestampPattern.exec(value);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return NaN;
  const calendarDay = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== match[1]) return NaN;
  return Date.parse(value);
}

export async function runJSON(command, args) {
  try {
    const { stdout } = await execute(command, args, {
      timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, AWS_PAGER: "", GH_PAGER: "cat", AZURE_EXTENSION_USE_DYNAMIC_INSTALL: "no",
        AZURE_CORE_COLLECT_TELEMETRY: "0", CLOUDSDK_CORE_DISABLE_PROMPTS: "1" }
    });
    if (command === "gcloud" && args[0] === "auth" && args[1] === "print-access-token") {
      if (!stdout.trim() || /\s/.test(stdout.trim())) throw new Error("Invalid access token response.");
      return { accessToken: stdout.trim() };
    }
    return JSON.parse(stdout);
  } catch (error) {
    // CLI stderr can contain account details. Keep it out of browser responses.
    const reason = error.killed ? "timed out" : error instanceof SyntaxError ? "returned invalid JSON" : "failed";
    const awsErrorCode = command === "aws" ? /\(([A-Za-z0-9]+)\) when calling/.exec(error.stderr || "")?.[1] : undefined;
    const failure = new Error(`${command} ${args.slice(0, 2).join(" ")} ${reason}${awsErrorCode ? ` (${awsErrorCode})` : ""}. Check its authentication, permissions and configuration locally.`, { cause: error });
    failure.awsErrorCode = awsErrorCode;
    throw failure;
  }
}

export function configuration(env = process.env) {
  const regions = (env.CLOUDTIDY_REGIONS || "us-east-1").split(",").map(s => s.trim());
  const repositories = (env.CLOUDTIDY_REPOSITORIES || "").split(",").map(s => s.trim()).filter(Boolean);
  const rate = Number(env.CLOUDTIDY_GP3_RATE || "0.08");
  const services = (env.CLOUDTIDY_SERVICES ?? SERVICES.map(service => service.id).join(",")).split(",").map(s => s.trim());
  if (!regions.every(r => /^[a-z]{2}(?:-[a-z]+)+-\d$/.test(r))) throw new Error("Invalid CLOUDTIDY_REGIONS.");
  if (!repositories.every(r => repoPattern.test(r))) throw new Error("Invalid CLOUDTIDY_REPOSITORIES.");
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("CLOUDTIDY_GP3_RATE must be a positive USD/GiB-month rate.");
  if (!services.every(service => SERVICES.some(s => s.id === service))) throw new Error("Invalid CLOUDTIDY_SERVICES. Choose supported service IDs, separated by commas.");
  const csv = value => [...new Set((value || "").split(",").map(s => s.trim()).filter(Boolean))];
  const select = (value, available, label) => {
    const selected = csv(value ?? available.map(s => s.id).join(","));
    if (!selected.length || !selected.every(id => available.some(s => s.id === id))) throw new Error(`Invalid ${label}.`);
    return selected;
  };
  const providers = select(env.CLOUDTIDY_PROVIDERS ?? "aws", PROVIDERS, "CLOUDTIDY_PROVIDERS");
  const azureSubscriptions = csv(env.CLOUDTIDY_AZURE_SUBSCRIPTIONS);
  const gcpProjects = csv(env.CLOUDTIDY_GCP_PROJECTS);
  const kubeContexts = csv(env.CLOUDTIDY_KUBE_CONTEXTS);
  const kubeNamespaces = csv(env.CLOUDTIDY_KUBE_NAMESPACES);
  if (!azureSubscriptions.every(id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) throw new Error("Invalid Azure subscription ID.");
  if (!gcpProjects.every(id => /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(id))) throw new Error("Invalid GCP project ID.");
  if (!kubeContexts.every(id => /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,255}$/.test(id))) throw new Error("Invalid Kubernetes context.");
  if (!kubeNamespaces.every(id => id === "*" || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(id))
    || (kubeNamespaces.includes("*") && kubeNamespaces.length !== 1)) throw new Error("Invalid Kubernetes namespace scope.");
  if (providers.includes("azure") && !azureSubscriptions.length) throw new Error("Azure requires explicit CLOUDTIDY_AZURE_SUBSCRIPTIONS.");
  if (providers.includes("gcp") && !gcpProjects.length) throw new Error("GCP requires explicit CLOUDTIDY_GCP_PROJECTS.");
  if (providers.includes("kubernetes") && (!kubeContexts.length || !kubeNamespaces.length)) throw new Error("Kubernetes requires explicit contexts and namespaces.");
  const kubeFlavor = env.CLOUDTIDY_KUBE_FLAVOR || "kubernetes";
  if (!["kubernetes", "openshift"].includes(kubeFlavor)) throw new Error("Invalid CLOUDTIDY_KUBE_FLAVOR.");
  const kubeDefaults = kubeFlavor === "openshift" ? KUBE_SERVICES : KUBE_SERVICES.filter(s => s.id !== "KUBE_ROUTE");
  const billingProviders = csv(env.CLOUDTIDY_BILLING);
  if (!billingProviders.every(p => ["aws", "azure", "gcp"].includes(p) && providers.includes(p))) throw new Error("Billing providers must be selected cloud providers.");
  const billingTable = env.CLOUDTIDY_GCP_BILLING_TABLE || "";
  if (billingTable && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(billingTable))
    throw new Error("Invalid GCP billing export table.");
  if (billingProviders.includes("gcp") && !billingTable) throw new Error("GCP billing requires CLOUDTIDY_GCP_BILLING_TABLE.");
  const operations = operationsConfiguration(env);
  if (operations.telemetry.some(p => !providers.includes(p))) throw new Error("Telemetry providers must be selected.");
  if (operations.minutes && env.CLOUDTIDY_LIVE !== "1") throw new Error("Scheduled scanning requires explicit live mode.");
  if (operations.mode === "internal" && env.CLOUDTIDY_LIVE === "1" && providers.includes("aws") && !operations.awsAccounts.length)
    throw new Error("Internal AWS scans require an explicit AWS account allowlist.");
  const costs = csv(env.CLOUDTIDY_RESOURCE_COSTS);
  if (!costs.every(p => ["aws", "azure", "gcp"].includes(p) && providers.includes(p))) throw new Error("Invalid resource-cost provider.");
  const detailedBillingTable = env.CLOUDTIDY_GCP_DETAILED_BILLING_TABLE || "";
  if (costs.includes("gcp") && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(detailedBillingTable))
    throw new Error("GCP resource costs require a detailed billing export table.");
  return { live: env.CLOUDTIDY_LIVE === "1", regions: [...new Set(regions)], repositories, rate, services: [...new Set(services)],
    providers, azureSubscriptions, gcpProjects, kubeContexts, kubeNamespaces, kubeFlavor, billingProviders, billingTable,
    azureServices: select(env.CLOUDTIDY_AZURE_SERVICES, AZURE_SERVICES, "CLOUDTIDY_AZURE_SERVICES"),
    gcpServices: select(env.CLOUDTIDY_GCP_SERVICES, GCP_SERVICES, "CLOUDTIDY_GCP_SERVICES"),
    kubeServices: select(env.CLOUDTIDY_KUBE_SERVICES, kubeDefaults, "CLOUDTIDY_KUBE_SERVICES"),
    operations, evidence: env.CLOUDTIDY_EVIDENCE === "1", resourceCosts: costs, detailedBillingTable };
}

export function assess(resource, tags, pull, now = new Date()) {
  const evidence = [];
  const protectedResource = ["prod", "production"].includes((tags.Environment || "").trim().toLowerCase())
    || (tags["cloudtidy:protected"] || "").trim().toLowerCase() === "true" || resource.deleteProtected === true;
  const preview = ["preview", "pr", "ephemeral"].includes((tags.Environment || "").trim().toLowerCase());
  const expiration = tags["cloudtidy:expires-at"];
  const expiresAt = expirationTime(expiration);
  const expired = Number.isFinite(expiresAt) && expiresAt <= now.getTime();
  if (preview) evidence.push("Environment tag explicitly identifies a temporary environment.");
  if (expired) evidence.push(`Explicit expiration passed: ${expiration}.`);
  if (expiration && !Number.isFinite(expiresAt)) evidence.push("Expiration tag is invalid; it is not used as cleanup evidence.");
  if (pull) evidence.push(`GitHub PR #${pull.number} is ${pull.state}${pull.merged_at ? " (merged)" : ""}.`);
  if (resource.kind === "EBS" && resource.state === "available") evidence.push("AWS reports the volume is detached. This does not prove its data is disposable.");
  const findings = [...(resource.configurationFindings || [])];
  if (resource.kind === "EIP" && resource.state === "unassociated") findings.push("Elastic IP has no association; ownership and intended reservation still require review.");
  if (resource.kind === "ELB" && resource.targetGroupCount === 0) findings.push("No target groups reported. Listeners, fixed responses and traffic have not been inspected.");
  if (resource.kind === "LOGS" && resource.retentionDays === null) findings.push("Log retention is unlimited. Define retention with the owner; compliance may require long-term storage.");
  evidence.push(...findings);
  if (resource.inventoryNote) evidence.push(resource.inventoryNote);
  if (protectedResource) evidence.push("Production/protection metadata, namespace protection or provider deletion protection blocks cleanup candidacy.");
  const candidate = !protectedResource && preview && (expired || pull?.state === "closed");
  const retentionReview = ["EBS", "SNAPSHOT", "RDS", "RDS_CLUSTER", "S3", "LOGS", "AZ_DISK", "AZ_STORAGE", "GCP_DISK", "GCP_STORAGE", "KUBE_PVC"].includes(resource.kind);
  const resourceReview = {
    EBS: "Confirm backups, retention requirements and whether volume data is still needed.",
    SNAPSHOT: "Confirm backup policies, image/restore dependencies and retention. Source volume size is not snapshot billed size.",
    RDS: "Confirm database consumers, cluster membership, final snapshots, backups and retention before any IaC change.",
    S3: "Inspect object versions, Object Lock, replication, consumers and retention separately. No objects were read.",
    LOGS: "Confirm application consumers, audit/compliance retention and export requirements. No log events were read.",
    EIP: "Inspect ENIs, NAT dependencies, DNS and allowlists before releasing an IP.",
    NAT: "Inspect subnet routes and outbound dependencies. Gateway state does not establish utilization.",
    ELB: "Inspect listeners, target health, DNS, fixed responses and traffic before changing a load balancer.",
    EKS: "Inspect node groups, Fargate, workloads, persistent volumes and cluster consumers separately; Kubernetes is not queried."
  }[resource.kind] || (resource.provider === "kubernetes"
    ? "Inspect namespace consumers, controllers, PVC retention and platform dependencies. Namespace removal would affect all its resources."
    : "Confirm traffic, attached storage, backups, retention and shared services are no longer needed.");
  return {
    candidate, protected: protectedResource, evidence, findings,
    reason: protectedResource ? "Protected resource" : pull?.state === "closed" && preview ? "Closed preview PR"
      : expired && preview ? "Expired preview environment" : "Insufficient lifecycle evidence",
    risk: retentionReview ? "Data retention review required" : "Dependency review required",
    nextSteps: [
      "Confirm the owner and inspect all dependencies before any change.",
      resourceReview,
      "Make a reviewed infrastructure-as-code change in the owning repository. CloudTidy does not delete resources."
    ]
  };
}

export async function scan(config, run = runJSON, now = new Date()) {
  if (!config.live) throw new Error("Live scanning is disabled. Set CLOUDTIDY_LIVE=1 explicitly.");
  const baseRun = run;
  run = (command, args) => baseRun(command, command === "aws" && config.operations.profile ? [...args, "--profile", config.operations.profile] : args);
  const resources = [], rawResources = [], coverage = [], pulls = new Map();
  let awsAccount = null;
  if (config.providers.includes("aws")) {
    const identity = await run("aws", ["sts", "get-caller-identity", "--region", config.regions[0], "--output", "json"]);
    if (typeof identity.Account !== "string") throw new Error("AWS returned an invalid account identity.");
    if (config.operations.awsAccounts.length && !config.operations.awsAccounts.includes(identity.Account)) throw new Error("AWS identity is outside the approved account allowlist.");
    awsAccount = identity.Account;
    for (const region of config.regions) {
      for (const service of config.services) {
        if (service === "S3" && region !== config.regions[0]) continue;
        let items;
        try { items = await inventory(service, region, identity.Account, config.regions, run); }
        catch (error) { throw new Error(`${service} inventory failed in ${region}. ${error.message}`, { cause: error }); }
        if (service === "S3") {
          for (const bucketRegion of config.regions) coverage.push({ provider: "aws", account: identity.Account, service, region: bucketRegion,
            count: items.filter(r => r.region === bucketRegion).length });
        } else coverage.push({ provider: "aws", account: identity.Account, service, region, count: items.length });
        rawResources.push(...items.map(resource => ({ ...resource, provider: "aws", account: identity.Account })));
      }
    }
  }
  for (const [provider, collector] of [["azure", azureInventory], ["gcp", gcpInventory], ["kubernetes", kubernetesInventory]]) {
    if (!config.providers.includes(provider)) continue;
    let collected;
    try { collected = await collector(config, run); }
    catch (error) { throw new Error(`${provider} inventory failed. ${error.message}`, { cause: error }); }
    rawResources.push(...collected.resources); coverage.push(...collected.coverage);
  }
  await enrichEvidence(rawResources, config, run, now);
  for (const resource of rawResources) {
    const tags = lifecycleMetadata(resource.tags);
    const repository = tags["cloudtidy:repository"] || "";
    const number = tags["cloudtidy:pr"] || "";
    let pull = null;
    let githubNote = "No valid, allowlisted repository and PR tags; GitHub lifecycle is unverified.";
    if (config.repositories.includes(repository) && /^[1-9]\d{0,8}$/.test(number)) {
      const key = `${repository}#${number}`;
      if (!pulls.has(key)) {
        const result = await run("gh", ["api", `repos/${repository}/pulls/${number}`, "--hostname", "github.com"]);
        if (!["open", "closed"].includes(result.state) || result.number !== Number(number)) throw new Error("GitHub returned an invalid pull request.");
        pulls.set(key, { number: result.number, state: result.state, merged_at: result.merged_at || null,
          url: `https://github.com/${repository}/pull/${number}` });
      }
      pull = pulls.get(key);
      githubNote = "Lifecycle verified through GitHub's read-only API.";
    }
    const estimatedMonthlyCost = resource.provider === "aws" && resource.kind === "EBS" && resource.volumeType === "gp3"
      && Number.isFinite(resource.size) && resource.size > 0
      ? Math.round(resource.size * config.rate * 100) / 100 : null;
    const assessment = assess(resource, tags, pull, now);
    resources.push({
      ...resource, tags,
      name: tags.Name || resource.name || resource.id, owner: tags["cloudtidy:owner"] || tags.Owner || "Unassigned",
      repository, pull, githubNote, estimatedMonthlyCost,
      costBasis: estimatedMonthlyCost === null ? "Unknown monthly cleanup estimate. Observed provider spend, when available, is shown separately."
        : `Storage-only estimate at configured gp3 rate $${config.rate}/GiB-month. Excludes provisioned IOPS, throughput, discounts and taxes; not verified billing.`,
      ...assessment, readiness: { ...resource.readiness, status: assessment.protected || resource.readiness.status === "blocked" ? "blocked" : "needs-review" }
    });
  }
  const billing = await queryBilling(config, awsAccount, run, now);
  await resourceCosts(resources, config, run, now);
  return { mode: "live", scannedAt: now.toISOString(), account: config.providers.length === 1 && awsAccount ? awsAccount : "Configured scopes",
    providers: config.providers, resources, coverage, billing };
}

export function demoReport() {
  const now = new Date();
  const fixtures = [
    ["vol-0a71c9e42", "checkout-preview-data", "EBS", "available", "Platform", "closed", true, 240, "us-east-1"],
    ["i-0b82f1d93", "payments-pr-284", "EC2", "running", "Payments", "closed", false, null, "us-east-1"],
    ["vol-0c93a2e64", "search-preview-cache", "EBS", "available", "Search", "open", true, 96, "eu-west-1"],
    ["i-0d14b3f75", "api-pr-301", "EC2", "stopped", "API", "open", false, null, "eu-west-1"],
    ["vol-0e25c4a86", "production-ledger", "EBS", "in-use", "Payments", "closed", true, 160, "us-east-1"],
    ["vol-0f36d5b97", "unassigned-volume", "EBS", "available", "Unassigned", null, false, 40, "us-east-1"],
    ["eipalloc-017", "unassigned-preview-ip", "EIP", "unassociated", "Networking", null, false, null, "us-east-1"],
    ["nat-018", "checkout-preview-egress", "NAT", "available", "Platform", "closed", false, null, "us-east-1"],
    ["arn:aws:elasticloadbalancing:eu-west-1:demo:loadbalancer/app/preview", "search-preview-alb", "ELB", "active", "Search", "closed", false, null, "eu-west-1"],
    ["arn:aws:rds:us-east-1:demo:db:preview", "payments-preview-db", "RDS", "available", "Payments", "closed", false, null, "us-east-1"],
    ["snap-019", "checkout-preview-backup", "SNAPSHOT", "completed", "Platform", "open", true, null, "us-east-1"],
    ["arn:aws:eks:eu-west-1:demo:cluster/preview", "preview-eks-cluster", "EKS", "ACTIVE", "Platform", "closed", false, null, "eu-west-1"],
    ["arn:aws:s3:::cloudtidy-preview-assets", "preview-assets", "S3", "exists", "Frontend", "open", true, null, "us-east-1"],
    ["arn:aws:logs:us-east-1:demo:log-group:/preview/api", "/preview/api", "LOGS", "exists", "API", null, false, null, "us-east-1"],
    ["arn:aws:ecs:us-east-1:demo:service/preview/api", "preview-ecs-api", "ECS", "ACTIVE", "API", "closed", false, null, "us-east-1"],
    ["arn:aws:lambda:us-east-1:demo:function:preview", "preview-function", "LAMBDA", "exists", "API", "open", true, null, "us-east-1"],
    ["arn:aws:autoscaling:us-east-1:demo:autoScalingGroup:preview", "preview-workers", "ASG", "exists", "Platform", "closed", false, null, "us-east-1"],
    ["arn:aws:ecr:us-east-1:demo:repository/preview", "preview-images", "ECR", "exists", "Platform", "open", true, null, "us-east-1"],
    ["arn:aws:rds:us-east-1:demo:cluster:production", "production-aurora", "RDS_CLUSTER", "available", "Payments", "closed", true, null, "us-east-1"]
  ];
  const resources = fixtures.map(([id, name, kind, state, owner, prState, expired, cost, region], index) => {
      const tags = { Environment: index === 4 ? "production" : index === 5 ? "unknown" : "preview" };
      if (expired) tags["cloudtidy:expires-at"] = new Date(now.getTime() - 86400000).toISOString();
      const pull = prState ? { number: 284 + index, state: prState, url: null, merged_at: null } : null;
      const details = {
        NAT: { VPC: "vpc-demo", "Routes and utilization": "Not inspected" },
        ELB: { Type: "application", "Target groups": "0" },
        RDS: { Engine: "postgres", "Deletion protection": "Enabled", "Backup retention": "7 days" },
        SNAPSHOT: { "Source volume": "vol-0a71c9e42", "Retention and restore dependencies": "Not inspected" },
        EKS: { "Kubernetes version": "Demo version", "Workload visibility": "Not inspected: no Kubernetes API access" },
        S3: { "Object contents": "Not read", "Storage, versions and retention": "Not inspected" },
        LOGS: { Retention: "Never expires", "Log contents": "Not read" }
      }[kind] || {};
      const resource = { id, name, kind, state, owner, region, provider: "aws", account: "Demo workspace", tags, details,
        ...(kind === "ELB" ? { targetGroupCount: 0 } : {}), ...(kind === "LOGS" ? { retentionDays: null } : {}),
        ...(["RDS", "RDS_CLUSTER"].includes(kind) ? { deleteProtected: true } : {}),
        repository: prState ? "example/platform" : "", pull,
        githubNote: "Synthetic fixture. No AWS or GitHub account was queried.",
        estimatedMonthlyCost: cost, costBasis: cost === null ? "Unknown resource cost." : "Synthetic monthly USD estimate for demonstration only." };
      return { ...resource, ...assess(resource, tags, pull, now) };
  });
  for (const service of ALL_SERVICES.filter(s => s.provider !== "aws")) {
    const provider = service.provider;
    const cluster = provider === "kubernetes" ? (service.id === "KUBE_ROUTE" ? "aro-demo" : "rosa-demo") : undefined;
    const resource = {
      provider, kind: service.id, account: cluster || `${provider}-demo`, region: cluster || (provider === "azure" ? "eastus" : "us-central1"),
      id: `${provider}-demo-${service.id}`, name: service.id.toLowerCase().replaceAll("_", "-") + "-preview",
      state: service.id === "KUBE_POD" ? "Failed" : "exists", owner: "Platform", cluster,
      namespace: provider === "kubernetes" ? "preview-checkout" : undefined,
      tags: { Environment: "preview", "cloudtidy:expires-at": new Date(now.getTime() - 86400000).toISOString() },
      repository: "example/platform", pull: null, estimatedMonthlyCost: null, costBasis: "Unknown resource cost. Synthetic demo.",
      githubNote: "Synthetic fixture. No cloud, Kubernetes or GitHub account was queried.",
      deleteProtected: service.id === "GCP_VM",
      details: { Scope: cluster || `${provider}-demo`, Visibility: provider === "kubernetes" ? "Synthetic workload metadata; no containers, secrets or logs read." : "Synthetic metadata; no account queried." },
      configurationFindings: ["AZ_DISK", "GCP_DISK"].includes(service.id) ? ["Detached disk metadata; data and backup review required."]
        : service.id === "KUBE_POD" ? ["Pod phase is Failed. Inspect its controller before any change."] : []
    };
    resources.push({ ...resource, ...assess(resource, resource.tags, null, now) });
  }
  const coverage = [];
  for (const resource of resources) {
    resource.usage = { status: resource.kind === "EC2" ? "activity-observed" : "unknown",
      source: "Synthetic telemetry example", samples: resource.kind === "EC2" ? 336 : 0,
      note: "Demo only. No monitoring API was queried." };
    resource.dependencies = { consumers: resource.id === "vol-0a71c9e42"
      ? [{ kind: "EC2", id: "i-demo-consumer", name: "preview-api" }] : [], references: [],
      coverage: "Synthetic example, not a complete dependency graph." };
    resource.retention = { status: "unverified", metadata: {}, note: "Demo: backups and restore capability are not verified." };
    resource.readiness = { status: resource.protected || resource.dependencies.consumers.length || resource.usage.status === "activity-observed"
      ? "blocked" : "needs-review", note: "Synthetic review blockers. Never deletion approval." };
    if (resource.kind === "EC2") resource.reportedCosts = [{ amount: 42, currency: "USD", source: "Synthetic resource billing",
      start: new Date(now.getTime() - 14 * 86400000).toISOString(), end: now.toISOString(), note: "Demo only, not spend or savings." }];
  }
  for (const service of ALL_SERVICES) {
    const scopes = service.provider === "aws" ? ["us-east-1", "eu-west-1"] : service.provider === "kubernetes" ? ["rosa-demo", "aro-demo"] : [service.provider === "azure" ? "eastus" : "us-central1"];
    for (const region of scopes) {
      const items = resources.filter(r => r.provider === service.provider && r.kind === service.id && r.region === region);
      coverage.push({ provider: service.provider, account: service.provider === "aws" ? "Demo workspace" : service.provider === "kubernetes" ? region : `${service.provider}-demo`,
        service: service.id, region, count: items.length });
    }
  }
  return { mode: "demo", scannedAt: now.toISOString(), account: "Demo workspace", providers: PROVIDERS.map(p => p.id), resources, coverage,
    billing: { enabled: ["aws", "azure", "gcp"], note: "Synthetic demonstration only. No billing query was executed.",
      summaries: ["aws", "azure", "gcp"].map((provider, index) => ({
        provider, account: `${provider}-demo`, start: new Date(now.getTime() - 30 * 86400000).toISOString().slice(0, 10),
        end: now.toISOString().slice(0, 10), source: "Synthetic billing demo", note: "Illustrative amounts, not actual spend or savings.",
        rows: [{ service: "Compute", currency: "USD", amount: 1200 + index * 300 }, { service: "Storage", currency: "USD", amount: 180 + index * 70 }]
      })) } };
}
