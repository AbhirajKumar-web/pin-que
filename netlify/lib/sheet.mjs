// Talks to your Google Apps Script web app (the one attached to your Sheet).
// Contract assumed:
//   GET  SHEET_API_URL?token=...                      -> rows as JSON (array, or { rows: [...] })
//   POST SHEET_API_URL  body {token, action, row}     -> action "update" | "add"
// The real Sheet token lives only in Netlify environment variables.

const TIMEOUT_MS = 10000;
const SECRET_ENV_NAMES = [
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
];

export function redactSecrets(value) {
  let message = String(value == null ? "" : value);
  for (const name of SECRET_ENV_NAMES) {
    const values = String(process.env[name] || "").split(",");
    for (const secret of values.map((entry) => entry.trim()).filter(Boolean)) {
      for (const candidate of [secret, encodeURIComponent(secret)]) {
        message = message.split(candidate).join("[redacted]");
      }
    }
  }
  return message;
}

export function need(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

async function parse(res) {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      redactSecrets(
        `Sheet API request failed (HTTP ${res.status}): ${text.slice(0, 100).replace(/\s+/g, " ")}`
      )
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      redactSecrets(
        `Sheet API did not return JSON (HTTP ${res.status}): ${text.slice(0, 100).replace(/\s+/g, " ")}`
      )
    );
  }
}

// Raw call: returns whatever JSON the Apps Script sent back.
export async function callSheet(method, payload, options = {}) {
  const base = need("SHEET_API_URL");
  const token = need("SHEET_TOKEN");
  const timeoutMs = Math.max(1, Math.min(TIMEOUT_MS, options.timeoutMs || TIMEOUT_MS));
  let res;
  if (method === "GET") {
    const url = new URL(base);
    url.searchParams.set("token", token);
    res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } else {
    res = await fetch(base, {
      method: "POST",
      // text/plain avoids a CORS preflight that Apps Script can't answer.
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ ...payload, token }),
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  const data = await parse(res);
  if (data && data.error) throw new Error(`Sheet API error: ${data.error}`);
  return data;
}

export async function getRows(options) {
  const data = await callSheet("GET", undefined, options);
  const rows = Array.isArray(data) ? data : data.rows;
  if (!Array.isArray(rows)) throw new Error("Sheet API response has no rows array");
  return rows;
}

export function updateRow(row, options) {
  return callSheet("POST", { action: "update", row }, options);
}
