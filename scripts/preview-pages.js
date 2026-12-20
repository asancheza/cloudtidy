import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pageFiles } from "./build-pages.js";

const root = fileURLToPath(new URL("../dist/", import.meta.url));
export function previewPages(directory = root, base = "/cloudtidy/") {
  if (!/^\/[A-Za-z0-9_-]+\/$/.test(base)) throw new Error("Invalid preview project path.");
  const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".json": "application/json", ".woff2": "font/woff2" };
  return createServer(async (req, res) => {
    if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || "")) { res.writeHead(403); res.end(); return; }
    if (!["GET", "HEAD"].includes(req.method)) { res.writeHead(405); res.end(); return; }
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/" || path === base.slice(0, -1)) { res.writeHead(302, { Location: base }); res.end(); return; }
    const name = path === base ? "index.html" : path.startsWith(base) ? path.slice(base.length) : null;
    if (!pageFiles.includes(name)) { res.writeHead(404); res.end("Not found"); return; }
    try {
      const data = await readFile(join(directory, name));
      res.writeHead(200, { "Content-Type": types[name.slice(name.lastIndexOf("."))] || "text/plain",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (error) {
      console.error("Static preview failed:", error.code || error.name);
      res.writeHead(error.code === "ENOENT" ? 404 : 500); res.end("Build the static site before previewing.");
    }
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = previewPages();
  server.listen(4319, "127.0.0.1", () => console.log("Static CloudTidy: http://127.0.0.1:4319/cloudtidy/"));
  process.once("SIGTERM", () => server.close());
  process.once("SIGINT", () => server.close());
}
