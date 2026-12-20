import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildPages, pagesReport, pageFiles } from "../scripts/build-pages.js";
import { previewPages } from "../scripts/preview-pages.js";
import { createDemoClient } from "../web/demo-client.js";
import { configurePages } from "../scripts/deploy-pages.js";
import { createHash } from "node:crypto";

function memoryStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
}
test("Pages configuration handles branch auto-enablement between GET and POST", async () => {
  const expected = { build_type: "legacy", source: { branch: "gh-pages", path: "/" }, html_url: "https://asancheza.github.io/cloudtidy/" };
  const methods = [];
  const github = async args => {
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
    methods.push(method);
    if (methods.length === 1) throw Object.assign(new Error("Not found"), { stderr: "gh: Not Found (HTTP 404)" });
    if (method === "POST") throw Object.assign(new Error("Already enabled"), { stderr: "gh: GitHub Pages is already enabled. (HTTP 409)" });
    return JSON.stringify(expected);
  };
  assert.deepEqual(await configurePages(github, "asancheza/cloudtidy"), expected);
  assert.deepEqual(methods, ["GET", "POST", "GET"]);
  await assert.rejects(configurePages(async () => { throw new Error("Permission denied"); }, "asancheza/cloudtidy"), /Permission denied/);
});

test("Pages configuration confirms source with GET after an empty PUT response", async () => {
  const expected = { build_type: "legacy", source: { branch: "gh-pages", path: "/" }, html_url: "https://asancheza.github.io/cloudtidy/" };
  const methods = [];
  const github = async args => {
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
    methods.push(method);
    if (method === "PUT") return "";
    return JSON.stringify(methods.length === 1 ? { ...expected, build_type: "workflow" } : expected);
  };
  assert.deepEqual(await configurePages(github, "asancheza/cloudtidy"), expected);
  assert.deepEqual(methods, ["GET", "PUT", "GET"]);
});

test("Pages build contains only synthetic data and works under a repository project prefix", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cloudtidy-pages-"));
  let server;
  t.after(async () => { if (server) await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  const old = process.env.CLOUDTIDY_GCP_PROJECTS;
  process.env.CLOUDTIDY_GCP_PROJECTS = "PRIVATE-CANARY-DO-NOT-PUBLISH";
  try { await buildPages(directory); }
  finally { if (old === undefined) delete process.env.CLOUDTIDY_GCP_PROJECTS; else process.env.CLOUDTIDY_GCP_PROJECTS = old; }
  assert.deepEqual((await readdir(directory)).sort(), [...pageFiles].sort());
  const landing = await readFile(join(directory, "index.html"), "utf8");
  assert.match(landing, /href="\.\/landing\.css\?v=[a-f0-9]{12}"/);
  assert.match(landing, /href="\.\/linear-theme\.css\?v=[a-f0-9]{12}"/);
  assert.match(landing, /src="\.\/landing\.js\?v=[a-f0-9]{12}"/);
  assert.match(landing, /role="tab" href="\.\/demo\.html\?v=[a-f0-9]{12}"/);
  assert.match(landing, /data-src="\.\/demo\.html\?v=[a-f0-9]{12}"/);
  assert.equal(/<iframe[^>]*\ssrc=/.test(landing), false);
  assert.equal(landing.includes("{{RESOURCE_COUNT}}"), false);
  assert.equal(/(?:href|src)="\//.test(landing), false);
  const html = await readFile(join(directory, "demo.html"), "utf8");
  const styleVersion = createHash("sha256").update(await readFile(join(directory, "landing.css"))).digest("hex").slice(0, 12);
  const demoVersion = createHash("sha256").update(html).digest("hex").slice(0, 12);
  assert.ok(landing.includes(`href="./landing.css?v=${styleVersion}"`));
  assert.ok(landing.includes(`data-src="./demo.html?v=${demoVersion}"`));
  assert.ok(html.includes('name="cloudtidy-deployment" content="static"'));
  assert.match(html, /href="\.\/style\.css\?v=[a-f0-9]{12}"/);
  assert.ok(html.indexOf('href="./linear-theme.css?v=') > html.indexOf('href="./style.css?v='));
  assert.equal(/(?:href|src)="\//.test(html), false);
  const json = await readFile(join(directory, "demo.json"), "utf8");
  assert.equal(json.includes("PRIVATE-CANARY"), false);
  const report = JSON.parse(json);
  assert.equal(report.resources.length, 41);
  assert.equal(report.configuration.availableServices.length, 37);
  assert.equal(report.configuration.live, false);
  assert.equal(report.operations.mode, "static");
  assert.ok(report.resources.every(r => r.review === "pending" && r.githubNote.includes("Synthetic")));
  server = previewPages(directory, "/cloudtidy/");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(url + "/cloudtidy/");
  assert.equal(page.status, 200);
  for (const name of pageFiles) assert.equal((await fetch(url + `/cloudtidy/${name}`)).status, 200);
  assert.equal((await fetch(url + "/cloudtidy/InterVariable.woff2")).headers.get("content-type"), "font/woff2");
  assert.equal((await readFile(join(directory, "InterVariable.woff2"))).toString("ascii", 0, 4), "wOF2");
  assert.ok((await readFile(join(directory, "Inter-LICENSE.txt"), "utf8")).includes("SIL OPEN FONT LICENSE Version 1.1"));
  assert.equal((await fetch(url + "/api/report")).status, 404);
  assert.equal((await fetch(url + "/cloudtidy/.data/state.json")).status, 404);
});

test("Pages build refuses unexpected output files rather than publishing or deleting them", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cloudtidy-pages-private-"));
  t.after(() => rm(directory, { recursive: true }));
  await writeFile(join(directory, "state.json"), "PRIVATE");
  await assert.rejects(buildPages(directory), /unexpected files/);
  assert.equal(await readFile(join(directory, "state.json"), "utf8"), "PRIVATE");
});

test("static reviews, refreshes, drafts and exports stay in the browser; real actions never fetch", async () => {
  const storage = memoryStorage(), base = pagesReport();
  const calls = [];
  const fetcher = async url => { calls.push(String(url)); return new Response(JSON.stringify(base)); };
  const url = new URL("https://asancheza.github.io/cloudtidy/demo.json");
  const client = await createDemoClient(url, { storage, fetcher });
  const candidate = base.resources.find(r => r.candidate);
  let report = await client.request("/api/review", { key: candidate.key, status: "reviewed" });
  assert.equal(report.resources.find(r => r.key === candidate.key).review, "reviewed");
  assert.equal(report.history[0].type, "review");
  const restored = await createDemoClient(url, { storage, fetcher });
  report = await restored.request("/api/export");
  assert.equal(report.resources.find(r => r.key === candidate.key).review, "reviewed");
  assert.equal((await restored.request("/api/jobs", { mode: "demo" })).status, "completed");
  const draft = await restored.request("/api/proposals", { key: candidate.key });
  assert.equal(draft.mode, "demo");
  assert.ok(draft.body.includes("SYNTHETIC DEMO ONLY"));
  for (const [path, body] of [["/api/jobs", { mode: "live" }], ["/api/backup", {}], ["/api/schedule", { minutes: 60 }],
    ["/api/proposals/publish", { id: draft.id, approved: true }], ["/auth/logout", {}]])
    await assert.rejects(restored.request(path, body), /Unavailable/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call === url.href));
  const protectedResource = base.resources.find(r => r.protected);
  await assert.rejects(client.request("/api/review", { key: protectedResource.key, status: "reviewed" }), /eligible/);
});

test("blocked browser storage is disclosed and write failures preserve the prior demo state", async () => {
  const url = new URL("https://asancheza.github.io/cloudtidy/demo.json");
  const fetcher = async () => new Response(JSON.stringify(pagesReport()));
  const client = await createDemoClient(url, { fetcher, storage: {
    getItem() { throw new Error("Storage blocked"); }, setItem() { throw new Error("Storage blocked"); }
  } });
  assert.ok((await client.request("/api/report")).operations.storageWarning.includes("could not be restored"));
  const failed = await createDemoClient(url, { fetcher, storage: { getItem: () => null, setItem() { throw new Error("Quota"); } } });
  const candidate = (await failed.request("/api/report")).resources.find(r => r.candidate);
  await assert.rejects(failed.request("/api/review", { key: candidate.key, status: "reviewed" }), /preserved/);
  assert.equal((await failed.request("/api/report")).resources.find(r => r.key === candidate.key).review, "pending");
});
