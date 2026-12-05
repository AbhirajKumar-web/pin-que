// API proxy for the dashboard.
// The dashboard sends your ADMIN_PASSWORD as "token". This function checks it,
// then forwards the request to Apps Script using the real SHEET_TOKEN,
// which never appears in the page's source.

import { callSheet, redactSecrets } from "../lib/sheet.mjs";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const ALLOWED_ACTIONS = new Set(["update", "add"]);

export default async (req) => {
  const password = process.env.ADMIN_PASSWORD;
  if (!password) return json({ error: "ADMIN_PASSWORD is not set" }, 500);

  try {
    if (req.method === "GET") {
      const token = new URL(req.url).searchParams.get("token");
      if (token !== password) return json({ error: "Unauthorized" }, 401);
      return json(await callSheet("GET"));
    }

    if (req.method === "POST") {
      let body;
      try {
        body = JSON.parse(await req.text());
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      if (body.token !== password) return json({ error: "Unauthorized" }, 401);
      if (!ALLOWED_ACTIONS.has(body.action)) return json({ error: "Unknown action" }, 400);
      const { token: _ignored, ...payload } = body;
      return json(await callSheet("POST", payload));
    }

    return json({ error: "Method not allowed" }, 405);
  } catch (err) {
    return json({ error: redactSecrets(err.message || err) }, 502);
  }
};
