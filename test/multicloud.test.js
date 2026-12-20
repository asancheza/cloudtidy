import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuration, scan, demoReport, ALL_SERVICES } from "../src/scanner.js";
import { AZURE_SERVICES } from "../src/azure-inventory.js";
import { GCP_SERVICES } from "../src/gcp-inventory.js";
import { KUBE_SERVICES } from "../src/kubernetes-inventory.js";
import { queryBilling } from "../src/billing.js";
import { keyFor, scanHistory, createApp } from "../src/server.js";

const now = new Date("2026-12-19T14:00:00Z");
const subscription = "11111111-2222-3333-4444-555555555555";
const lifecycle = { environment: "preview", "cloudtidy:expires-at": "2026-12-18T00:00:00Z", Owner: "Platform" };

test("providers and scopes are opt-in, explicit and validated", () => {
  assert.deepEqual(configuration({}).providers, ["aws"]);
  assert.deepEqual(configuration({}).billingProviders, []);
  for (const env of [
    { CLOUDTIDY_PROVIDERS: "other" }, { CLOUDTIDY_PROVIDERS: "azure" }, { CLOUDTIDY_PROVIDERS: "gcp" },
    { CLOUDTIDY_PROVIDERS: "kubernetes" }, { CLOUDTIDY_GCP_PROJECTS: "bad'; DROP" },
    { CLOUDTIDY_KUBE_CONTEXTS: "--insecure-skip-tls-verify" }, { CLOUDTIDY_KUBE_NAMESPACES: "*,preview" },
    { CLOUDTIDY_AZURE_SUBSCRIPTIONS: "--subscription" }, { CLOUDTIDY_BILLING: "gcp" },
    { CLOUDTIDY_GCP_BILLING_TABLE: "project.dataset.table` UNION SELECT 1" }
  ]) assert.throws(() => configuration(env));
  assert.equal(configuration({ CLOUDTIDY_KUBE_FLAVOR: "kubernetes" }).kubeServices.includes("KUBE_ROUTE"), false);
  assert.equal(configuration({ CLOUDTIDY_KUBE_FLAVOR: "openshift" }).kubeServices.includes("KUBE_ROUTE"), true);
});

function azureRunner() {
  return async (command, args) => {
    assert.equal(command, "az");
    assert.equal(args[args.indexOf("--subscription") + 1], subscription);
    if (args[0] === "account") return { id: subscription };
    if (args[0] === "rest") {
      assert.equal(args[args.indexOf("--method") + 1], "get");
      const url = new URL(args[args.indexOf("--url") + 1]);
      const type = /resourceType eq '(.+)'/.exec(url.searchParams.get("$filter"))[1];
      assert.equal(url.pathname, `/subscriptions/${subscription}/resources`);
      return { value: [{ id: `/subscriptions/${subscription}/resourceGroups/preview/providers/${type}/example` }] };
    }
    if (args[1] === "show") {
      const id = args[args.indexOf("--ids") + 1];
      return { id, name: "preview", location: "eastus", tags: lifecycle,
        properties: { provisioningState: "Succeeded", diskState: "Unattached", diskSizeGB: 100,
          backendAddressPools: [], clusterProfile: { version: "4.demo" }, secretProperty: "NOT_FOR_EXPORT" } };
    }
    throw new Error("Unexpected Azure command");
  };
}
test("Azure covers all seven types with explicit subscription reads and sanitized metadata", async () => {
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_PROVIDERS: "azure", CLOUDTIDY_AZURE_SUBSCRIPTIONS: subscription });
  const report = await scan(config, azureRunner(), now);
  assert.equal(report.resources.length, AZURE_SERVICES.length);
  assert.ok(report.resources.every(r => r.provider === "azure" && r.account === subscription && r.candidate && r.owner === "Platform"));
  assert.ok(report.resources.every(r => r.estimatedMonthlyCost === null));
  assert.deepEqual(report.resources.filter(r => r.findings.length).map(r => r.kind), ["AZ_DISK", "AZ_IP", "AZ_LB"]);
  assert.equal(JSON.stringify(report).includes("NOT_FOR_EXPORT"), false);
  assert.equal(report.coverage.length, 7);
  await assert.rejects(scan(config, async (command, args) => args[0] === "account" ? { id: "other" } : azureRunner()(command, args), now), /different subscription/);
  await assert.rejects(scan(config, async (command, args) => args[0] === "rest" ? { value: [{ id: "/subscriptions/other/resource" }] } : azureRunner()(command, args), now), /out-of-scope/);
  await assert.rejects(scan(config, async (command, args) => args[0] === "rest" ? { value: [], nextLink: "https://evil.example/steal" } : azureRunner()(command, args), now), /inventory pagination/);
});

test("Azure follows subscription-scoped inventory pages without dropping resources", async () => {
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_PROVIDERS: "azure",
    CLOUDTIDY_AZURE_SUBSCRIPTIONS: subscription, CLOUDTIDY_AZURE_SERVICES: "AZ_VM" });
  let pages = 0;
  const report = await scan(config, async (command, args) => {
    if (args[0] !== "rest") return azureRunner()(command, args);
    pages++;
    const url = new URL(args[args.indexOf("--url") + 1]); url.searchParams.set("$skiptoken", "next-page");
    return { value: [{ id: `/subscriptions/${subscription}/resourceGroups/preview/providers/Microsoft.Compute/virtualMachines/example${pages}` }],
      nextLink: pages === 1 ? url.href : undefined };
  }, now);
  assert.equal(pages, 2);
  assert.equal(report.resources.length, 2);
  assert.equal(report.coverage[0].count, 2);
});

test("GCP covers all six types with label-compatible lifecycle and protected resources", async () => {
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_PROVIDERS: "gcp", CLOUDTIDY_GCP_PROJECTS: "demo-project" });
  const run = async (command, args) => {
    assert.equal(command, "gcloud");
    assert.equal(args[args.indexOf("--project") + 1], "demo-project");
    if (args[0] === "projects") return { projectId: "demo-project" };
    const definition = GCP_SERVICES.find(service => service.command[0] === args[0] && service.command[1] === args[1]);
    assert.ok(definition);
    return [{ name: "preview", selfLink: `https://example/projects/demo-project/${definition.id}/preview`,
      location: "us-central1", status: definition.id === "GCP_IP" ? "RESERVED" : "RUNNING",
      deletionProtection: definition.id === "GCP_VM", labels: { environment: "preview", cloudtidy_owner: "platform",
        cloudtidy_expires_on: "2026-12-18", cloudtidy_repo_owner: "acme", cloudtidy_repo_name: "app" },
      masterAuth: { password: "NOT_FOR_EXPORT" } }];
  };
  const report = await scan(config, run, now);
  assert.equal(report.resources.length, 6);
  assert.ok(report.resources.every(r => r.owner === "platform" && r.repository === "acme/app"));
  assert.equal(report.resources.find(r => r.kind === "GCP_VM").candidate, false);
  assert.equal(report.resources.find(r => r.kind === "GCP_VM").protected, true);
  assert.ok(report.resources.filter(r => r.kind !== "GCP_VM").every(r => r.candidate));
  assert.equal(JSON.stringify(report).includes("NOT_FOR_EXPORT"), false);
  assert.deepEqual(report.resources.filter(r => r.findings.length).map(r => r.kind), ["GCP_DISK", "GCP_IP"]);
  await assert.rejects(scan(config, async (command, args) => args[0] === "projects" ? { projectId: "other-project" } : run(command, args), now), /different project/);
});

function namespace(name, protectedNamespace = false) {
  return { kind: "Namespace", metadata: { uid: `ns-${name}`, name,
    labels: { "cloudtidy.io/environment": protectedNamespace ? "production" : "preview" },
    annotations: { "cloudtidy.io/owner": "platform", "cloudtidy.io/expires-at": "2026-12-18T00:00:00Z",
      "kubectl.kubernetes.io/last-applied-configuration": "DO_NOT_PERSIST_ANNOTATION" } },
    status: { phase: "Active" } };
}
function kubeRunner(protectedNamespace = false) {
  return async (command, args) => {
    assert.equal(command, "kubectl");
    assert.deepEqual(args.slice(0, 2), ["--context", "rosa-preview"]);
    assert.equal(args[2], "get");
    if (args[3] === "namespace") return namespace(args[4], protectedNamespace);
    const name = args[args.indexOf("--namespace") + 1];
    return { items: [{ metadata: { uid: `${args[3]}-uid`, name: "preview", namespace: name,
      labels: { "cloudtidy.io/environment": "preview" }, annotations: { "cloudtidy.io/protected": "false", other: "DO_NOT_PERSIST_ANNOTATION" } },
      spec: { replicas: 1, resources: { requests: { storage: "10Gi" } }, containers: [{ env: [{ value: "DO_NOT_PERSIST_ENV" }] }],
        tls: { key: "DO_NOT_PERSIST_TLS" } }, status: { phase: args[3] === "pods" ? "Failed" : args[3] === "persistentvolumeclaims" ? "Pending" : "Running" } }] };
  };
}
test("Kubernetes/OpenShift covers scoped resources, inherits lifecycle and never persists sensitive specs", async () => {
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_PROVIDERS: "kubernetes",
    CLOUDTIDY_KUBE_CONTEXTS: "rosa-preview", CLOUDTIDY_KUBE_NAMESPACES: "preview", CLOUDTIDY_KUBE_FLAVOR: "openshift" });
  const report = await scan(config, kubeRunner(), now);
  assert.equal(report.resources.length, KUBE_SERVICES.length);
  assert.ok(report.resources.every(r => r.candidate && r.owner === "platform" && r.namespace === "preview"));
  assert.equal(JSON.stringify(report).includes("DO_NOT_PERSIST"), false);
  assert.deepEqual(report.resources.filter(r => r.findings.length).map(r => r.kind), ["KUBE_POD", "KUBE_PVC"]);
  const protectedReport = await scan(config, kubeRunner(true), now);
  assert.ok(protectedReport.resources.every(r => r.protected && !r.candidate));
  const denied = async (command, args) => {
    if (args[3] === "routes.route.openshift.io") throw new Error("Forbidden routes");
    return kubeRunner()(command, args);
  };
  await assert.rejects(scan(config, denied, now), /kubernetes inventory failed.*Forbidden routes/);
});

test("system namespaces stay protected and unexpected namespace responses fail", async () => {
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_PROVIDERS: "kubernetes",
    CLOUDTIDY_KUBE_CONTEXTS: "rosa-preview", CLOUDTIDY_KUBE_NAMESPACES: "kube-system", CLOUDTIDY_KUBE_SERVICES: "KUBE_NAMESPACE,KUBE_POD" });
  const report = await scan(config, kubeRunner(), now);
  assert.ok(report.resources.every(r => r.protected && !r.candidate));
  await assert.rejects(scan(config, async (command, args) => args[3] === "namespace" ? namespace("different") : kubeRunner()(command, args), now), /different namespace/);
});

test("child metadata can override namespace owner but never inherit its display name", async () => {
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_PROVIDERS: "kubernetes",
    CLOUDTIDY_KUBE_CONTEXTS: "rosa-preview", CLOUDTIDY_KUBE_NAMESPACES: "preview", CLOUDTIDY_KUBE_SERVICES: "KUBE_POD" });
  const report = await scan(config, async (command, args) => {
    const response = await kubeRunner()(command, args);
    if (args[3] === "namespace") response.metadata.labels.name = "namespace-display-name";
    else response.items[0].metadata.labels.Owner = "api";
    return response;
  }, now);
  assert.equal(report.resources[0].owner, "api");
  assert.equal(report.resources[0].name, "preview");
});

test("new AWS collectors use read APIs, batch ECS services and preserve RDS cluster protection", async () => {
  let batches = 0;
  const pairs = [{ Key: "Environment", Value: "preview" }, { Key: "cloudtidy:expires-at", Value: "2026-12-18T00:00:00Z" }];
  const run = async (command, args) => {
    assert.equal(command, "aws");
    switch (args.slice(0, 2).join(" ")) {
      case "sts get-caller-identity": return { Account: "123456789012" };
      case "ecs list-clusters": return { clusterArns: ["arn:cluster"] };
      case "ecs list-services": return { serviceArns: Array.from({ length: 11 }, (_, i) => `arn:service:${i}`) };
      case "ecs describe-services": {
        batches++;
        assert.equal(args[args.indexOf("--include") + 1], "TAGS");
        const arns = args.slice(args.indexOf("--services") + 1, args.indexOf("--include"));
        return { failures: [], services: arns.map(serviceArn => ({ serviceArn, serviceName: serviceArn, status: "ACTIVE",
          tags: pairs.map(t => ({ key: t.Key, value: t.Value })) })) };
      }
      case "lambda list-functions": return { Functions: [{ FunctionArn: "arn:lambda", FunctionName: "preview" }] };
      case "lambda list-tags": return { Tags: Object.fromEntries(pairs.map(t => [t.Key, t.Value])) };
      case "autoscaling describe-auto-scaling-groups": return { AutoScalingGroups: [{ AutoScalingGroupARN: "arn:asg", Tags: pairs }] };
      case "ecr describe-repositories": return { repositories: [{ repositoryArn: "arn:ecr", repositoryName: "preview" }] };
      case "ecr list-tags-for-resource": return { tags: pairs };
      case "rds describe-db-clusters": return { DBClusters: [{ DBClusterArn: "arn:rds", Status: "available", DeletionProtection: true, DBClusterMembers: [] }] };
      case "rds list-tags-for-resource": return { TagList: pairs };
      default: throw new Error("Unexpected operation");
    }
  };
  const report = await scan(configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "ECS,LAMBDA,ASG,ECR,RDS_CLUSTER" }), run, now);
  assert.equal(batches, 2);
  assert.equal(report.resources.length, 15);
  assert.ok(report.resources.filter(r => r.kind !== "RDS_CLUSTER").every(r => r.candidate));
  assert.equal(report.resources.find(r => r.kind === "RDS_CLUSTER").protected, true);
});

test("billing is opt-in, preserves currencies and never mutates cleanup cost estimates", async () => {
  let calls = 0;
  const unused = await queryBilling(configuration({}), null, async () => { calls++; throw new Error("Unrequested billing"); }, now);
  assert.equal(calls, 0);
  assert.deepEqual(unused.summaries, []);
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "EIP", CLOUDTIDY_BILLING: "aws" });
  const report = await scan(config, async (_, args) => {
    if (args[0] === "sts") return { Account: "123456789012" };
    if (args[0] === "ec2") return { Addresses: [{ AllocationId: "eipalloc-preview", Tags: [
      { Key: "Environment", Value: "preview" }, { Key: "cloudtidy:expires-at", Value: "2026-12-18T00:00:00Z" }
    ] }] };
    assert.deepEqual(args.slice(0, 2), ["ce", "get-cost-and-usage"]);
    return { ResultsByTime: [{ Estimated: true, Groups: [
      { Keys: ["EC2"], Metrics: { UnblendedCost: { Amount: "100.50", Unit: "USD" } } },
      { Keys: ["Storage"], Metrics: { UnblendedCost: { Amount: "-2.5", Unit: "EUR" } } }
    ] }] };
  }, now);
  assert.equal(report.resources[0].estimatedMonthlyCost, null);
  assert.deepEqual(report.billing.summaries[0].rows.map(r => [r.amount, r.currency]), [[100.5, "USD"], [-2.5, "EUR"]]);
  assert.match(report.billing.summaries[0].note, /estimated/);
});

test("Azure billing pagination stays within subscription and GCP SQL is constrained", async () => {
  const azure = configuration({ CLOUDTIDY_PROVIDERS: "azure", CLOUDTIDY_AZURE_SUBSCRIPTIONS: subscription, CLOUDTIDY_BILLING: "azure" });
  let pages = 0;
  const runner = async (command, args) => {
    assert.equal(command, "az");
    assert.deepEqual(args.slice(0, 3), ["rest", "--method", "post"]);
    assert.equal(JSON.parse(args[args.indexOf("--body") + 1]).type, "ActualCost");
    pages++;
    return { properties: { columns: [{ name: "PreTaxCost" }, { name: "ServiceName" }, { name: "Currency" }],
      rows: [[12.3, "Compute", "USD"]], nextLink: pages === 1 ? `https://management.azure.com/subscriptions/${subscription}/providers/Microsoft.CostManagement/query?api-version=2023-11-01&skiptoken=page2` : null } };
  };
  const billing = await queryBilling(azure, null, runner, now);
  assert.equal(pages, 2);
  assert.equal(billing.summaries[0].rows.length, 1);
  assert.equal(billing.summaries[0].rows[0].amount, 24.6);
  await assert.rejects(queryBilling(azure, null, async () => ({
    properties: { columns: [{ name: "PreTaxCost" }, { name: "ServiceName" }, { name: "Currency" }], rows: [],
      nextLink: "https://evil.example/steal" }
  }), now), /Invalid.*pagination/);
  const gcp = configuration({ CLOUDTIDY_PROVIDERS: "gcp", CLOUDTIDY_GCP_PROJECTS: "demo-project", CLOUDTIDY_BILLING: "gcp",
    CLOUDTIDY_GCP_BILLING_TABLE: "export-project.dataset.gcp_billing_export_v1_demo" });
  const result = await queryBilling(gcp, null, async (command, args) => {
    assert.equal(command, "bq");
    assert.ok(args.includes("--maximum_bytes_billed=1000000000"));
    assert.ok(args.at(-1).includes("project.id = 'demo-project'"));
    assert.ok(args.at(-1).includes("UNNEST(credits)"));
    return [{ service: "Compute", currency: "USD", amount: "25.00" }];
  }, now);
  assert.equal(result.summaries[0].rows[0].amount, 25);
});

test("history distinguishes scoped observations and identities across providers", () => {
  const resource = { id: "same", name: "resource", provider: "aws", account: "same", region: "us-east-1", kind: "EBS" };
  const previous = { mode: "live", scannedAt: now.toISOString(), resources: [resource] };
  assert.notEqual(keyFor(previous, resource), keyFor(previous, { ...resource, provider: "gcp" }));
  const changedScope = { mode: "live", scannedAt: now.toISOString(), resources: [],
    coverage: [{ provider: "aws", account: "same", service: "EBS", region: "eu-west-1" }] };
  assert.equal(scanHistory(previous, changedScope).eventCount, 0);
  const sameScope = { ...changedScope, coverage: [{ provider: "aws", account: "same", service: "EBS", region: "us-east-1" }] };
  assert.equal(scanHistory(previous, sameScope).events[0].type, "no-longer-listed");
  const namespaceChanged = { ...resource, provider: "kubernetes", kind: "KUBE_POD", scanScope: '["preview"]' };
  assert.equal(scanHistory({ ...previous, resources: [namespaceChanged] }, {
    ...sameScope, coverage: [{ provider: "kubernetes", account: "same", service: "KUBE_POD", region: "us-east-1", scanScope: '["different"]' }]
  }).eventCount, 0);
});

test("legacy AWS reviews remain isolated and successful activity persists across restarts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cloudtidy-multicloud-"));
  let server;
  t.after(async () => { if (server) await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  const original = demoReport();
  const aws = original.resources.find(r => r.candidate && r.provider === "aws");
  const gcp = { ...aws, provider: "gcp", kind: "GCP_DISK" };
  original.resources = [aws, gcp];
  const legacy = `${original.mode}:${aws.account}:${aws.region}:${aws.id}`;
  await writeFile(join(directory, "state.json"), JSON.stringify({ report: original, reviews: { [legacy]: "reviewed" } }));
  const config = configuration({});
  async function start() {
    server = await createApp({ directory, config });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }
  let url = await start();
  let report = await (await fetch(url + "/api/report")).json();
  assert.equal(report.resources[0].review, "reviewed");
  assert.equal(report.resources[1].review, "pending");
  const response = await fetch(url + "/api/scan", { method: "POST", headers: { Origin: url, "Content-Type": "application/json" }, body: '{"mode":"demo"}' });
  assert.equal(response.status, 200);
  await new Promise(resolve => server.close(resolve));
  url = await start();
  report = await (await fetch(url + "/api/report")).json();
  assert.equal(report.history[0].type, "scan");
  assert.equal((await (await fetch(url + "/api/history")).json()).length, 1);
  assert.equal(report.resources.find(r => r.id === aws.id && r.provider === "aws").review, "reviewed");
  assert.equal(new Set(report.resources.map(r => r.kind)).size, ALL_SERVICES.length);
});
