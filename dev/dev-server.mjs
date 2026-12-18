// Local test server. No installs needed: run with `npm run dev`.
// - Serves public/
// - Runs the REAL netlify/functions/queue.mjs, post-pin.mjs, and generate-pin.mjs
// - Fakes Google Apps Script with in-memory data; mocks AI stages whose providers are not configured
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "public");
const PORT = Number(process.env.PORT || 8888);

function parseKeys(value) {
  return String(value == null ? "" : value)
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
}

function redactSecrets(value) {
  let message = String(value == null ? "" : value);
  for (const name of [
    "SHEET_TOKEN",
    "ADMIN_PASSWORD",
    "PINTEREST_ACCESS_TOKEN",
    "PINTEREST_CLIENT_ID",
    "PINTEREST_CLIENT_SECRET",
    "PINTEREST_REFRESH_TOKEN",
    "NVIDIA_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "HF_API_TOKEN",
    "IMGBB_API_KEY",
    "CLOUDFLARE_API_TOKEN",
  ]) {
    for (const secret of String(process.env[name] || "").split(",").map((entry) => entry.trim()).filter(Boolean)) {
      message = message.split(secret).join("[redacted]");
      message = message.split(encodeURIComponent(secret)).join("[redacted]");
    }
  }
  return message;
}

try {
  const envText = await readFile(path.join(root, ".env"), "utf8");
  for (const line of envText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (key && value) process.env[key] = value;
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const TEST_FIXTURE = process.env.PINQUEUE_TEST_FIXTURE === "true";
const SHEET_MODE = !TEST_FIXTURE && process.env.SHEET_API_URL && process.env.SHEET_TOKEN ? "LIVE" : "MOCK";
const NVIDIA_KEYS = parseKeys(process.env.NVIDIA_API_KEY);
const OPENROUTER_KEYS = parseKeys(process.env.OPENROUTER_API_KEY);
const GEMINI_KEYS = parseKeys(process.env.GEMINI_API_KEY);
const CLOUDFLARE_CONFIGURED = Boolean(
  process.env.CLOUDFLARE_ACCOUNT_ID &&
  process.env.CLOUDFLARE_API_TOKEN &&
  String(process.env.ENABLE_CLOUDFLARE_COVER || "true").toLowerCase() === "true"
);
const providerSummary = (name, keys) => `${name} (${keys} ${keys === 1 ? "key" : "keys"})`;
const COPY_PROVIDERS = [
  providerSummary("Gemini", GEMINI_KEYS.length),
  providerSummary("OpenRouter", OPENROUTER_KEYS.length),
  providerSummary("NVIDIA NIM (optional last fallback)", NVIDIA_KEYS.length),
];
const COPY_MODE = NVIDIA_KEYS.length || OPENROUTER_KEYS.length || GEMINI_KEYS.length
  ? `LIVE (${COPY_PROVIDERS.join(", ")})`
  : `MOCK (${COPY_PROVIDERS.join(", ")})`;
const IMAGE_MODE =
  (CLOUDFLARE_CONFIGURED && process.env.IMGBB_API_KEY) ||
  (process.env.IMGBB_API_KEY && (GEMINI_KEYS.length || process.env.HF_API_TOKEN))
    ? "LIVE"
    : "MOCK";
const PINTEREST_DRY_RUN = String(process.env.DRY_RUN || "true").toLowerCase() !== "false";
const PINTEREST_ENVIRONMENT =
  process.env.PINTEREST_ENV === "production" ? "production" : "sandbox";
if (SHEET_MODE === "MOCK") {
  process.env.SHEET_API_URL = `http://localhost:${PORT}/fake-sheet`;
  process.env.SHEET_TOKEN = "local-sheet-token";
}
process.env.ADMIN_PASSWORD ||= "local-mock-password";
if (process.env.DRY_RUN === undefined) process.env.DRY_RUN = "true";
process.env.PINQUEUE_MOCK_COPY = NVIDIA_KEYS.length || OPENROUTER_KEYS.length || GEMINI_KEYS.length ? "false" : "true";
process.env.PINQUEUE_MOCK_IMAGE = IMAGE_MODE === "MOCK" ? "true" : "false";

const mk = (id, product, key, link, title, status, fail = "") => ({
  id, product, image: `https://picsum.photos/seed/${key}/600/900`, source_image: "", affiliate_link: link,
  ai_title: title, ai_description: `Description for ${product}.`, board: "Aesthetic Amazon Home Finds",
  status, fail_reason: fail, updated_at: "",
});
let rows = [
  ...(TEST_FIXTURE
    ? [{
      ...mk("test-carousel", "Amazon India budget desk setup lamp", "test-carousel", "https://www.amazon.in/", "", "Pending"),
      image: "",
      source_image: "https://picsum.photos/seed/pinqueue-cover-test-one/600/900 https://picsum.photos/seed/pinqueue-cover-test-two/600/900",
      ai_title: "",
      ai_description: "",
      board: "Aesthetic Desk Setup India",
    }]
    : [
      mk(1, "Matte Black Ceramic Pour-Over Coffee Dripper Set", "coffee", "amzn.to/3pqCoffee01", "Matte Black Pour-Over Dripper", "Pending"),
      mk(2, "Cordless Brass & Matte Black LED Desk Lamp", "lamp", "amzn.to/3pqLamp02", "Cordless Brass Desk Lamp", "Approved"),
      mk(3, "Ribbed Borosilicate Iced Coffee Tumbler with Bamboo Lid", "tumbler", "amzn.to/3pqTumbler03", "Ribbed Glass Iced Coffee Tumbler", "Approved"),
      mk(4, "Charcoal Felt & Walnut Bedside Valet Organizer Tray", "tray", "amzn.to/3pqTray04", "Walnut and Felt Valet Tray", "Posted"),
      mk(5, "Speckled Stoneware Matcha Bowl & Bamboo Whisk Set", "matcha", "amzn.to/3pqMatcha05", "Speckled Matcha Bowl Set", "Failed", "Image could not be fetched"),
    ]),
];

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "Content-Type": type });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

// Pretend Apps Script: same contract as Code.gs
async function fakeSheet(req, res, url) {
  if (req.method === "GET") {
    if (url.searchParams.get("token") !== process.env.SHEET_TOKEN) return send(res, 200, { error: "Unauthorized" });
    return send(res, 200, rows);
  }
  let body;
  try { body = JSON.parse((await readBody(req)).toString()); } catch { return send(res, 200, { error: "Invalid JSON" }); }
  if (body.token !== process.env.SHEET_TOKEN) return send(res, 200, { error: "Unauthorized" });
  const row = body.row || {};
  const now = new Date().toISOString();
  if (body.action === "update") {
    const target = rows.find((r) => String(r.id) === String(row.id));
    if (!target) return send(res, 200, { error: `Row not found: ${row.id}` });
    for (const [k, v] of Object.entries(row)) if (k in target && k !== "id" && k !== "updated_at") target[k] = v;
    target.updated_at = now;
    console.log(`[fake-sheet] update row ${row.id}`);
    return send(res, 200, { ok: true, id: row.id });
  }
  if (body.action === "add") {
    const id = Math.max(0, ...rows.map((r) => Number(r.id) || 0)) + 1;
    const record = { id, product: "", image: "", source_image: "", affiliate_link: "", ai_title: "", ai_description: "", board: "", status: "Pending", fail_reason: "", ...row, id, updated_at: now };
    rows.push(record);
    console.log(`[fake-sheet] add row ${id}`);
    return send(res, 200, { ok: true, id, row: record });
  }
  return send(res, 200, { error: "Unknown action" });
}

// Run a real Netlify function (they use the web-standard Request/Response)
async function runFunction(name, req, res) {
  const mod = await import(pathToFileURL(path.join(root, "netlify", "functions", `${name}.mjs`)).href);
  const body = ["GET", "HEAD"].includes(req.method) ? undefined : await readBody(req);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) headers.set(key, value.join(", "));
    else if (value !== undefined) headers.set(key, value);
  }
  const request = new Request(new URL(req.url, `http://${req.headers.host || "localhost"}`), {
    method: req.method,
    headers,
    body,
  });
  const response = await mod.default(request);
  const responseBody = Buffer.from(await response.arrayBuffer());
  send(res, response.status, responseBody, response.headers.get("content-type") || "text/plain");
}

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

async function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed", "text/plain");
  let requestedPath;
  try {
    requestedPath = decodeURIComponent(url.pathname).replace(/^[/\\]+/, "") || "index.html";
  } catch {
    return send(res, 400, "Invalid URL path", "text/plain");
  }
  const filePath = path.resolve(publicDir, requestedPath);
  const relativePath = path.relative(publicDir, filePath);
  if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    return send(res, 403, "Forbidden", "text/plain");
  }
  try {
    const content = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    });
    res.end(req.method === "HEAD" ? undefined : content);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") return send(res, 404, "Not found", "text/plain");
    console.error("[dev-server] Static file error:", redactSecrets(error));
    send(res, 500, "Internal server error", "text/plain");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (url.pathname === "/fake-sheet") {
      if (SHEET_MODE !== "MOCK") return send(res, 404, "Not found", "text/plain");
      return await fakeSheet(req, res, url);
    }
    const functionMatch = /^\/\.netlify\/functions\/(queue|post-pin|generate-pin|automation-status|automation-run)$/.exec(url.pathname);
    if (functionMatch) return await runFunction(functionMatch[1], req, res);
    return await serveStatic(req, res, url);
  } catch (error) {
    console.error("[dev-server] Request failed:", redactSecrets(error));
    if (!res.headersSent) send(res, 500, "Internal server error", "text/plain");
    else res.destroy(error);
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Pin Queue local test server running at http://localhost:${PORT}`);
  console.log(`[dev-server] Google Sheet: ${SHEET_MODE}`);
  if (TEST_FIXTURE) console.log("[dev-server] Test fixture: in-memory Pending carousel row");
  console.log(`[dev-server] Copy LLM: ${COPY_MODE}`);
  console.log(
    `[dev-server] Image Generation: ${IMAGE_MODE} (Cloudflare cover: ${CLOUDFLARE_CONFIGURED ? "configured" : "unavailable"}, Gemini keys: ${GEMINI_KEYS.length}, Hugging Face configured: ${process.env.HF_API_TOKEN ? "yes" : "no"}, ImgBB configured: ${process.env.IMGBB_API_KEY ? "yes" : "no"})`
  );
  console.log(
    `[dev-server] Pinterest: ${PINTEREST_DRY_RUN ? "DRY_RUN" : "LIVE"} (${PINTEREST_ENVIRONMENT})`
  );
});
