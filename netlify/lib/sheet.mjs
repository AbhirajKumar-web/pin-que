// Talks to your Google Apps Script web app (the one attached to your Sheet).
// Contract assumed:
//   GET  SHEET_API_URL?token=...                      -> rows as JSON (array, or { rows: [...] })
//   POST SHEET_API_URL  body {token, action, row}     -> action "update" | "add"
// The real Sheet token lives only in Netlify environment variables.

const TIMEOUT_MS = 10000;

export function need(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

async function parse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Sheet API did not return JSON (HTTP ${res.status}): ${text.slice(0, 100).replace(/\s+/g, " ")}`
    );
  }
}

// Raw call: returns whatever JSON the Apps Script sent back.
export async function callSheet(method, payload) {
  const base = need("SHEET_API_URL");
  const token = need("SHEET_TOKEN");
  let res;
  if (method === "GET") {
    const url = new URL(base);
    url.searchParams.set("token", token);
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } else {
    res = await fetch(base, {
      method: "POST",
      // text/plain avoids a CORS preflight that Apps Script can't answer.
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ ...payload, token }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }
  const data = await parse(res);
  if (data && data.error) throw new Error(`Sheet API error: ${data.error}`);
  return data;
}

export async function getRows() {
  const data = await callSheet("GET");
  const rows = Array.isArray(data) ? data : data.rows;
  if (!Array.isArray(rows)) throw new Error("Sheet API response has no rows array");
  return rows;
}

export function updateRow(row) {
  return callSheet("POST", { action: "update", row });
}
