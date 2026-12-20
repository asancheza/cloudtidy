import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assess, configuration, demoReport, scan } from "../src/scanner.js";
import { createApp } from "../src/server.js";
import { inventory, SERVICES, tagMap } from "../src/aws-inventory.js";

const now = new Date("2026-12-19T12:00:00Z");
test("only explicit temporary lifecycle evidence creates candidates; protection wins", () => {
  const resource = { kind: "EBS", state: "available" };
  assert.equal(assess(resource, {}, null, now).candidate, false);
  assert.equal(assess(resource, { Environment: "preview" }, null, now).candidate, false);
  assert.equal(assess(resource, { Environment: "preview" }, { state: "closed", number: 2 }, now).candidate, true);
  for (const tags of [{ Environment: "production" }, { Environment: "preview", "cloudtidy:protected": "true" }]) {
    assert.equal(assess(resource, { ...tags, "cloudtidy:expires-at": "2026-01-01T00:00:00Z" }, { state: "closed", number: 2 }, now).candidate, false);
  }
  assert.equal(assess(resource, { Environment: "preview", "cloudtidy:expires-at": "invalid" }, null, now).candidate, false);
  for (const expiration of ["2026-02-30T00:00:00Z", "2026-01-01T00:00:00", "2026-01-01T24:00:00Z"]) {
    const result = assess(resource, { Environment: "preview", "cloudtidy:expires-at": expiration }, null, now);
    assert.equal(result.candidate, false);
    assert.ok(result.evidence.some(line => line.includes("invalid")));
  }
  assert.equal(assess(resource, { Environment: "preview", "cloudtidy:expires-at": "2027-01-01T00:00:00Z" }, null, now).candidate, false);
  assert.equal(assess(resource, { Environment: "preview", "cloudtidy:expires-at": "2026-01-01T00:00:00Z" }, null, now).candidate, true);
});

test("scanner uses only read APIs, caches tagged PRs, keeps compute cost unknown", async () => {
  const calls = [];
  const tags = [{ Key: "Environment", Value: "preview" }, { Key: "cloudtidy:repository", Value: "acme/app" }, { Key: "cloudtidy:pr", Value: "42" }];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "sts") return { Account: "123456789012" };
    if (args[1] === "describe-volumes") return { Volumes: [{ VolumeId: "vol-1", State: "available", Size: 100, VolumeType: "gp3", Tags: tags }] };
    if (args[1] === "describe-instances") return { Reservations: [{ Instances: [
      { InstanceId: "i-1", State: { Name: "running" }, Tags: tags },
      { InstanceId: "i-2", State: { Name: "terminated" }, Tags: tags }
    ] }] };
    if (command === "gh") return { number: 42, state: "closed" };
    throw new Error("Unexpected command");
  };
  const result = await scan(configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "EBS,EC2", CLOUDTIDY_REPOSITORIES: "acme/app" }), run, now);
  assert.equal(result.resources.length, 2);
  assert.equal(result.resources[0].estimatedMonthlyCost, 8);
  assert.equal(result.resources[1].estimatedMonthlyCost, null);
  assert.ok(result.resources.every(r => r.candidate));
  assert.equal(calls.filter(c => c[0] === "gh").length, 1);
  assert.deepEqual(calls.find(c => c[0] === "gh").slice(-2), ["--hostname", "github.com"]);
  assert.deepEqual(calls.map(c => c.slice(0, 3)), [
    ["aws", "sts", "get-caller-identity"], ["aws", "ec2", "describe-volumes"],
    ["aws", "ec2", "describe-instances"], ["gh", "api", "repos/acme/app/pulls/42"]
  ]);
});

test("unallowlisted repository never triggers GitHub access", async () => {
  const run = async (command, args) => {
    assert.equal(command, "aws");
    if (args[0] === "sts") return { Account: "123456789012" };
    if (args[1] === "describe-instances") return { Reservations: [] };
    return { Volumes: [{ VolumeId: "vol-2", State: "available", Size: 20, VolumeType: "gp2", Tags: [
      { Key: "Environment", Value: "preview" }, { Key: "cloudtidy:repository", Value: "other/repo" }, { Key: "cloudtidy:pr", Value: "2" }
    ] }] };
  };
  const report = await scan(configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "EBS,EC2", CLOUDTIDY_REPOSITORIES: "acme/app" }), run, now);
  assert.equal(report.resources[0].candidate, false);
  assert.equal(report.resources[0].estimatedMonthlyCost, null);
});

test("invalid configuration and disabled scanning fail explicitly", async () => {
  assert.throws(() => configuration({ CLOUDTIDY_GP3_RATE: "NaN" }));
  assert.throws(() => configuration({ CLOUDTIDY_REGIONS: "--endpoint-url" }));
  assert.throws(() => configuration({ CLOUDTIDY_REPOSITORIES: "bad/../../path" }));
  assert.throws(() => configuration({ CLOUDTIDY_SERVICES: "" }));
  assert.throws(() => configuration({ CLOUDTIDY_SERVICES: "EBS,unknown" }));
  assert.deepEqual(configuration({ CLOUDTIDY_SERVICES: "EBS,EIP,EBS" }).services, ["EBS", "EIP"]);
  await assert.rejects(scan(configuration({})), /disabled/);
});

test("HTTP review persists across restarts; failed scan preserves prior report; cross-origin writes rejected", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cloudtidy-test-"));
  let server;
  t.after(async () => { if (server) await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  const config = configuration({ CLOUDTIDY_LIVE: "1" });
  async function start() {
    server = await createApp({ directory, config, scanner: async () => { throw new Error("AWS test failure"); } });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }
  let url = await start();
  const post = (path, body, origin = url) => fetch(url + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
  const initial = await (await fetch(url + "/api/report")).json();
  const candidate = initial.resources.find(r => r.candidate);
  assert.equal((await post("/api/review", { key: candidate.key, status: "reviewed" }, "https://evil.example")).status, 403);
  assert.equal((await post("/api/review", { key: candidate.key, status: "reviewed" })).status, 200);
  await new Promise(resolve => server.close(resolve));
  url = await start();
  const restored = await (await fetch(url + "/api/report")).json();
  assert.equal(restored.resources.find(r => r.key === candidate.key).review, "reviewed");
  assert.equal((await post("/api/scan", { mode: "live" })).status, 500);
  const preserved = await (await fetch(url + "/api/report")).json();
  assert.equal(preserved.scannedAt, initial.scannedAt);
  assert.equal(preserved.resources.find(r => r.key === candidate.key).review, "reviewed");
  const protectedResource = preserved.resources.find(r => r.protected);
  assert.equal((await post("/api/review", { key: protectedResource.key, status: "reviewed" })).status, 400);
  assert.equal((await post("/api/scan", { mode: "wrong" })).status, 400);
  const exported = await fetch(url + "/api/export");
  assert.match(exported.headers.get("content-disposition"), /cloudtidy-report.json/);
  assert.equal((await exported.json()).resources.length, demoReport().resources.length);
});

test("all ten collectors preserve lifecycle tags, data protections and read-only inventory", async () => {
  const calls = [];
  const tags = { Environment: "preview", "cloudtidy:expires-at": "2026-01-01T00:00:00Z", "cloudtidy:owner": "Platform" };
  const pairs = Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
  const run = async (command, args) => {
    assert.equal(command, "aws");
    const operation = args.slice(0, 2).join(" ");
    calls.push(operation);
    assert.equal(args.at(-1), "json");
    switch (operation) {
      case "sts get-caller-identity": return { Account: "123456789012" };
      case "ec2 describe-instances": return { Reservations: [{ Instances: [
        { InstanceId: "i-demo", State: { Name: "running" }, Tags: pairs },
        { InstanceId: "i-terminated", State: { Name: "terminated" }, Tags: pairs }
      ] }] };
      case "ec2 describe-volumes": return { Volumes: [{ VolumeId: "vol-demo", State: "available", Size: 50, VolumeType: "gp3", Tags: pairs }] };
      case "ec2 describe-addresses": return { Addresses: [{ AllocationId: "eipalloc-demo", PublicIp: "192.0.2.1", Tags: pairs }] };
      case "ec2 describe-nat-gateways": return { NatGateways: [
        { NatGatewayId: "nat-demo", State: "available", Tags: pairs }, { NatGatewayId: "nat-deleted", State: "deleted" }
      ] };
      case "ec2 describe-snapshots":
        assert.deepEqual(args.slice(2, 4), ["--owner-ids", "self"]);
        return { Snapshots: [{ SnapshotId: "snap-demo", State: "completed", VolumeSize: 500, Tags: pairs }] };
      case "elbv2 describe-load-balancers": return { LoadBalancers: [{ LoadBalancerArn: "arn:aws:elb:demo", LoadBalancerName: "preview-alb", State: { Code: "active" } }] };
      case "elbv2 describe-tags": return { TagDescriptions: [{ ResourceArn: "arn:aws:elb:demo", Tags: pairs }] };
      case "elbv2 describe-target-groups": return { TargetGroups: [] };
      case "rds describe-db-instances": return { DBInstances: [{ DBInstanceArn: "arn:aws:rds:demo", DBInstanceIdentifier: "preview-db", DBInstanceStatus: "available", DeletionProtection: true }] };
      case "rds list-tags-for-resource": return { TagList: pairs };
      case "eks list-clusters": return { clusters: ["preview-cluster"] };
      case "eks describe-cluster": return { cluster: { arn: "arn:aws:eks:demo", name: "preview-cluster", status: "ACTIVE", version: "1.34", tags } };
      case "s3api list-buckets": return { Buckets: [{ Name: "cloudtidy-demo" }] };
      case "s3api head-bucket":
        assert.ok(args.includes("--expected-bucket-owner"));
        return { BucketRegion: "us-east-1" };
      case "s3api get-bucket-tagging": return { TagSet: pairs };
      case "logs describe-log-groups": return { logGroups: [{ arn: "arn:aws:logs:us-east-1:123456789012:log-group:/preview/demo:*", logGroupName: "/preview/demo" }] };
      case "logs list-tags-for-resource":
        assert.equal(args[3].endsWith(":*"), false);
        return { tags };
      default: throw new Error(`Unexpected operation ${operation}`);
    }
  };
  const originalServices = SERVICES.slice(0, 10);
  const report = await scan(configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: originalServices.map(s => s.id).join(",") }), run, now);
  assert.equal(report.resources.length, 10);
  assert.deepEqual(new Set(report.resources.map(r => r.kind)), new Set(originalServices.map(s => s.id)));
  assert.ok(report.coverage.every(entry => entry.count === 1));
  const db = report.resources.find(r => r.kind === "RDS");
  assert.equal(db.candidate, false);
  assert.equal(db.protected, true);
  assert.equal(db.name, "preview-db");
  assert.ok(report.resources.filter(r => r.kind !== "RDS").every(r => r.candidate));
  assert.ok(report.resources.every(r => r.owner === "Platform"));
  assert.equal(report.resources.find(r => r.kind === "EBS").estimatedMonthlyCost, 4);
  assert.ok(report.resources.filter(r => r.kind !== "EBS").every(r => r.estimatedMonthlyCost === null));
  assert.deepEqual(report.resources.filter(r => r.findings.length).map(r => r.kind), ["EIP", "ELB", "LOGS"]);
  assert.equal(new Set(report.resources.map(r => r.id)).size, 10);
  assert.ok(calls.includes("eks describe-cluster"));
});

test("configuration findings do not imply cleanup and deletion protection wins across types", () => {
  for (const resource of [
    { kind: "EIP", state: "unassociated" }, { kind: "ELB", state: "active", targetGroupCount: 0 },
    { kind: "LOGS", state: "exists", retentionDays: null }
  ]) {
    const result = assess(resource, {}, null, now);
    assert.equal(result.candidate, false);
    assert.equal(result.findings.length, 1);
    assert.ok(result.evidence.includes(result.findings[0]));
  }
  for (const kind of ["RDS", "EKS"]) {
    const result = assess({ kind, deleteProtected: true }, { Environment: "preview" }, { state: "closed", number: 1 }, now);
    assert.equal(result.candidate, false);
    assert.equal(result.protected, true);
  }
  assert.equal(assess({ kind: "LOGS", retentionDays: 30 }, {}, null, now).findings.length, 0);
  assert.equal(assess({ kind: "SNAPSHOT", state: "completed", details: { "Created at": "2000-01-01" } }, {}, null, now).candidate, false);
});

test("explicit service subsets report inspected zero inventories and never call other services", async () => {
  const run = async (_, args) => {
    if (args[0] === "sts") return { Account: "123456789012" };
    if (args[1] === "describe-addresses") return { Addresses: [] };
    if (args[1] === "describe-log-groups") return { logGroups: [] };
    throw new Error("Disabled collector was called");
  };
  const report = await scan(configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "EIP,LOGS" }), run, now);
  assert.deepEqual(report.resources, []);
  assert.deepEqual(report.coverage, [
    { provider: "aws", account: "123456789012", service: "EIP", region: "us-east-1", count: 0 },
    { provider: "aws", account: "123456789012", service: "LOGS", region: "us-east-1", count: 0 }
  ]);
  await assert.rejects(scan(configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "EIP" }), async (_, args) =>
    args[0] === "sts" ? { Account: "123456789012" } : {}), /EIP inventory failed.*missing Addresses/);
});

test("S3 discovery is account-wide once, inventories configured regions without duplicates, and handles only NoSuchTagSet", async () => {
  let listings = 0;
  const taggedBuckets = [];
  const run = async (_, args) => {
    if (args[0] === "sts") return { Account: "123456789012" };
    if (args[1] === "list-buckets") {
      listings++;
      return { Buckets: [{ Name: "east" }, { Name: "west" }, { Name: "outside", BucketRegion: "ap-south-1" }] };
    }
    if (args[1] === "head-bucket") return { BucketRegion: args[3] === "east" ? "us-east-1" : "eu-west-1" };
    if (args[1] === "get-bucket-tagging") {
      taggedBuckets.push(args[3]);
      if (args[3] === "east") throw Object.assign(new Error("No tag set"), { awsErrorCode: "NoSuchTagSet" });
      return { TagSet: [{ Key: "Environment", Value: "preview" }] };
    }
    throw new Error("Unexpected call");
  };
  const config = configuration({ CLOUDTIDY_LIVE: "1", CLOUDTIDY_SERVICES: "S3", CLOUDTIDY_REGIONS: "us-east-1,eu-west-1" });
  const report = await scan(config, run, now);
  assert.equal(listings, 1);
  assert.deepEqual(taggedBuckets, ["east", "west"]);
  assert.deepEqual(report.resources.map(r => r.region), ["us-east-1", "eu-west-1"]);
  assert.ok(report.resources[0].evidence.some(line => line.includes("NoSuchTagSet")));
  assert.equal(report.resources[0].candidate, false);
  assert.deepEqual(report.coverage.map(entry => entry.count), [1, 1]);
  await assert.rejects(scan(config, async (command, args) => {
    if (args[1] === "get-bucket-tagging") throw Object.assign(new Error("Denied"), { awsErrorCode: "AccessDenied" });
    return run(command, args);
  }, now), /S3 inventory failed.*Denied/);
});

test("load balancer tags are fetched in batches of 20; missing tag responses fail", async () => {
  const balancers = Array.from({ length: 21 }, (_, i) => ({ LoadBalancerArn: `arn:aws:elb:${i}`, State: { Code: "active" } }));
  const batches = [];
  const run = async (_, args) => {
    if (args[1] === "describe-load-balancers") return { LoadBalancers: balancers };
    if (args[1] === "describe-tags") {
      const arns = args.slice(3, args.indexOf("--region"));
      batches.push(arns.length);
      return { TagDescriptions: arns.map(ResourceArn => ({ ResourceArn, Tags: [] })) };
    }
    if (args[1] === "describe-target-groups") return { TargetGroups: [] };
    throw new Error("Unexpected call");
  };
  assert.equal((await inventory("ELB", "us-east-1", "123456789012", ["us-east-1"], run)).length, 21);
  assert.deepEqual(batches, [20, 1]);
  await assert.rejects(inventory("ELB", "us-east-1", "123456789012", ["us-east-1"], async (command, args) =>
    args[1] === "describe-tags" ? { TagDescriptions: [] } : run(command, args)), /omitted load balancer tags/);
  assert.throws(() => tagMap([{ Key: "Environment", Value: 42 }]), /tag value/);
});
