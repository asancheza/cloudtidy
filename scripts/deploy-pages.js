import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPages, pageFiles } from "./build-pages.js";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
async function run(command, args, options = {}) {
  return (await execute(command, args, { cwd: root, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
    ...options })).stdout.trim();
}
export async function configurePages(github, repository) {
  const endpoint = `repos/${repository}/pages`;
  let pages;
  try { pages = JSON.parse(await github(["api", endpoint])); }
  catch (error) {
    if (!error.stderr?.includes("HTTP 404")) throw error;
  }
  if (!pages) {
    try {
      await github(["api", endpoint, "--method", "POST",
        "-f", "build_type=legacy", "-f", "source[branch]=gh-pages", "-f", "source[path]=/"]);
    } catch (error) {
      if (!error.stderr?.includes("GitHub Pages is already enabled. (HTTP 409)")) throw error;
    }
    pages = JSON.parse(await github(["api", endpoint]));
  }
  if (pages.build_type !== "legacy" || pages.source?.branch !== "gh-pages" || pages.source?.path !== "/") {
    await github(["api", endpoint, "--method", "PUT",
      "-f", "build_type=legacy", "-f", "source[branch]=gh-pages", "-f", "source[path]=/"]);
    pages = JSON.parse(await github(["api", endpoint]));
  }
  if (!pages.html_url || pages.build_type !== "legacy" || pages.source?.branch !== "gh-pages" || pages.source?.path !== "/")
    throw new Error("GitHub did not confirm the expected Pages URL and gh-pages source.");
  return pages;
}
async function deploy() {
  const remote = await run("git", ["remote", "get-url", "origin"]);
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote);
  if (!match) throw new Error("Pages deployment requires a canonical GitHub HTTPS origin.");
  const repository = `${match[1]}/${match[2]}`;
  const token = process.env.GH_TOKEN || await run("gh", ["auth", "token", "--hostname", "github.com", "--user", match[1]]);
  const env = { ...process.env, GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0", GIT_TRACE: "0", GIT_TRACE_CURL: "0", GIT_CURL_VERBOSE: "0" };
  delete env.GIT_CURL_VERBOSE;
  const github = args => run("gh", args, { env });
  const metadata = JSON.parse(await github(["api", `repos/${repository}`, "--jq", "{permissions,html_url}"]));
  if (!metadata.permissions.push || !metadata.permissions.admin) throw new Error("Pages deployment requires repository write and Pages-admin access.");
  const user = JSON.parse(await github(["api", "user", "--jq", "{login,id}"]));
  const artifact = await buildPages();
  const directory = await mkdtemp(join(tmpdir(), "cloudtidy-deploy-"));
  const git = args => run("git", ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", ...args], { cwd: directory, env });
  try {
    await git(["init", "--quiet", "--initial-branch=gh-pages"]);
    await git(["remote", "add", "origin", remote]);
    const existing = await git(["ls-remote", "--heads", "origin", "gh-pages"]);
    if (existing) {
      await git(["fetch", "--quiet", "origin", "gh-pages"]);
      await git(["checkout", "--quiet", "-B", "gh-pages", "FETCH_HEAD"]);
    }
    await git(["config", "user.name", user.login]);
    await git(["config", "user.email", `${user.id}+${user.login}@users.noreply.github.com`]);
    for (const file of pageFiles) await copyFile(join(artifact, file), join(directory, file));
    await git(["add", "--", ...pageFiles]);
    if (await git(["diff", "--cached", "--name-only"])) {
      await git(["commit", "--quiet", "-m", "Publish synthetic CloudTidy Pages demo"]);
      await git(["push", "origin", "HEAD:gh-pages"]);
    }
    const pages = await configurePages(github, repository);
    console.log(`Static files uploaded. Deployment is asynchronous: ${pages.html_url}`);
  } finally { await rm(directory, { recursive: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await deploy();
