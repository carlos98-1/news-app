// Mac mode: serves the app at http://localhost:5173 and refreshes the news every 30 minutes.
// Started at login by the LaunchAgent that scripts/install-mac.sh installs.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "./build.mjs";
import { getMarkets } from "./markets.mjs";

const PORT = 5173;
const EVERY_MS = 30 * 60 * 1000;
const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml",
};

createServer(async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return;
  }
  let path;
  try {
    path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (path === "/api/markets") {
    try {
      const body = JSON.stringify(await getMarkets());
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch (e) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "Market data unavailable" }));
    }
    return;
  }
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(PUBLIC, path));
  if (!file.startsWith(PUBLIC) || file.includes(`${sep}.`)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Feed: http://localhost:${PORT}`));

let running = false;
async function refresh() {
  if (running) return;
  running = true;
  console.log(`[${new Date().toLocaleString()}] refreshing`);
  try {
    await build();
  } catch (e) {
    console.error("build failed:", e);
  } finally {
    running = false;
  }
}

refresh();
setInterval(refresh, EVERY_MS);
