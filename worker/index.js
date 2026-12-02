// Bookmark sync for Feed. One JSON blob in KV, guarded by a bearer token.
//   GET  /bookmarks  -> the stored bookmarks object ({} if none)
//   PUT  /bookmarks  -> replace it (the app merges before writing)
// Secrets/vars: TOKEN (wrangler secret), ALLOWED_ORIGINS (comma-separated, in wrangler.toml).

const MAX_BYTES = 512 * 1024;

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") ?? "";
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Max-Age": "86400",
          Vary: "Origin",
        }
      : { Vary: "Origin" };
    const reply = (body, status = 200) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });

    if (req.method === "OPTIONS") return new Response(null, { status: cors["Access-Control-Allow-Origin"] ? 204 : 403, headers: cors });
    if (new URL(req.url).pathname !== "/bookmarks") return reply({ error: "not found" }, 404);
    if (!env.TOKEN) return reply({ error: "server not configured" }, 500);
    if (!(await tokenMatches(req.headers.get("Authorization") ?? "", env.TOKEN))) return reply({ error: "unauthorized" }, 401);

    if (req.method === "GET") return reply((await env.BOOKMARKS.get("bookmarks")) ?? "{}");

    if (req.method === "PUT") {
      const body = await req.text();
      if (body.length > MAX_BYTES) return reply({ error: "too large" }, 413);
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        return reply({ error: "invalid JSON" }, 400);
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) return reply({ error: "expected an object" }, 400);
      await env.BOOKMARKS.put("bookmarks", body);
      return reply({ ok: true });
    }

    return reply({ error: "method not allowed" }, 405);
  },
};

// Hash both sides so the comparison is constant-time and length-independent.
async function tokenMatches(header, token) {
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(token)),
  ]);
  return given.length > 0 && crypto.subtle.timingSafeEqual(a, b);
}
