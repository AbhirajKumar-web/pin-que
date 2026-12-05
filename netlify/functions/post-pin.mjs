// Scheduled function: posts the next Approved row to Pinterest.
// Schedule is set in netlify.toml (UTC). Runs only on published deploys.
//
// Safe defaults:
//   DRY_RUN is ON unless you set DRY_RUN=false
//   Pinterest SANDBOX is used unless you set PINTEREST_ENV=production

import { getRows, redactSecrets, updateRow } from "../lib/sheet.mjs";

const DRY_RUN = (process.env.DRY_RUN ?? "true").toLowerCase() !== "false";
const PINTEREST_BASE =
  process.env.PINTEREST_ENV === "production"
    ? "https://api.pinterest.com"
    : "https://api-sandbox.pinterest.com";
const TIMEOUT_MS = 10000;
const STUCK_MINUTES = 20;

const log = (...args) => console.log("[post-pin]", ...args);
const status = (row) => String(row.status || "").trim().toLowerCase();

// ---------- Pinterest helpers ----------

async function pinterest(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(redactSecrets(`Pinterest ${res.status}: ${data.message || "request failed"}`));
  }
  return data;
}

async function getAccessToken() {
  const {
    PINTEREST_CLIENT_ID: id,
    PINTEREST_CLIENT_SECRET: secret,
    PINTEREST_REFRESH_TOKEN: refresh,
    PINTEREST_ACCESS_TOKEN: access,
  } = process.env;

  // Preferred: refresh a short-lived token on every run.
  if (id && secret && refresh) {
    const res = await fetch(`${PINTEREST_BASE}/v5/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(
        redactSecrets(`Pinterest token refresh failed (${res.status}): ${data.message || "no message"}`)
      );
    }
    return data.access_token;
  }

  // Fallback: a fixed access token (it will expire and need replacing).
  if (access) return access;

  throw new Error(
    "No Pinterest credentials set. Set PINTEREST_ACCESS_TOKEN, or PINTEREST_CLIENT_ID + PINTEREST_CLIENT_SECRET + PINTEREST_REFRESH_TOKEN."
  );
}

async function findBoardId(token, boardValue) {
  const wanted = String(boardValue).trim();
  if (/^\d+$/.test(wanted)) return wanted; // already a board ID

  let bookmark;
  for (let page = 0; page < 5; page++) {
    const url = new URL(`${PINTEREST_BASE}/v5/boards`);
    url.searchParams.set("page_size", "250");
    if (bookmark) url.searchParams.set("bookmark", bookmark);
    const data = await pinterest(url, token);
    const hit = (data.items || []).find(
      (b) => String(b.name).trim().toLowerCase() === wanted.toLowerCase()
    );
    if (hit) return hit.id;
    bookmark = data.bookmark;
    if (!bookmark) break;
  }
  throw new Error(`Board "${wanted}" not found on this Pinterest account`);
}

function normalizeLink(link) {
  const trimmed = String(link).trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

// ---------- Sheet helpers ----------

function validate(row) {
  const missing = ["image", "ai_title", "ai_description", "affiliate_link", "board"].filter(
    (key) => !String(row[key] || "").trim()
  );
  if (missing.length) return `Missing fields: ${missing.join(", ")}`;
  if (!/^https?:\/\//i.test(String(row.image).trim())) {
    return "Image must be a public http(s) URL";
  }
  return null;
}

// A run killed by the 30s limit can leave a row stuck on Processing.
async function rescueStuckRows(rows) {
  const cutoff = Date.now() - STUCK_MINUTES * 60 * 1000;
  const stuck = rows
    .filter((r) => status(r) === "processing")
    .filter((r) => {
      const t = Date.parse(r.updated_at);
      return !Number.isNaN(t) && t < cutoff;
    })
    .slice(0, 3);
  for (const row of stuck) {
    log(`Row ${row.id} stuck on Processing, marking Failed`);
    await updateRow({
      id: row.id,
      status: "Failed",
      fail_reason: "Timed out while processing. Check Pinterest before retrying.",
    });
  }
}

// ---------- Main ----------

export default async () => {
  try {
    const rows = await getRows();
    await rescueStuckRows(rows);

    const next = rows.find((r) => status(r) === "approved");
    if (!next) {
      log("No approved rows. Nothing to post.");
      return new Response("Nothing to post");
    }

    const problem = validate(next);
    if (problem) {
      log(`Row ${next.id} invalid: ${problem}`);
      if (!DRY_RUN) {
        await updateRow({ id: next.id, status: "Failed", fail_reason: problem });
      }
      return new Response(`Row ${next.id} failed validation: ${problem}`);
    }

    if (DRY_RUN) {
      log("DRY RUN. Would post:", {
        id: next.id,
        board: next.board,
        title: String(next.ai_title).slice(0, 100),
        link: normalizeLink(next.affiliate_link),
        image: next.image,
      });
      return new Response(`Dry run: would post row ${next.id}`);
    }

    await updateRow({ id: next.id, status: "Processing", fail_reason: "" });

    let pinId;
    try {
      const token = await getAccessToken();
      const boardId = await findBoardId(token, next.board);
      const pin = await pinterest(`${PINTEREST_BASE}/v5/pins`, token, {
        method: "POST",
        body: JSON.stringify({
          board_id: boardId,
          title: String(next.ai_title).slice(0, 100),
          description: String(next.ai_description).slice(0, 800),
          link: normalizeLink(next.affiliate_link),
          media_source: { source_type: "image_url", url: String(next.image).trim() },
        }),
      });
      pinId = pin.id;
      log(`Posted row ${next.id} as pin ${pinId}`);
    } catch (err) {
      const reason = redactSecrets(err.message || err).slice(0, 300);
      log(`Row ${next.id} failed: ${reason}`);
      await updateRow({ id: next.id, status: "Failed", fail_reason: reason });
      return new Response(`Row ${next.id} failed: ${reason}`);
    }

    try {
      await updateRow({ id: next.id, status: "Posted", fail_reason: "" });
    } catch (err) {
      // Pin exists but the Sheet wasn't updated. Log loudly to avoid a duplicate post.
      log(
        `WARNING: pin ${pinId} was created but the Sheet update failed for row ${next.id}: ${redactSecrets(err.message)}`
      );
    }
    return new Response(`Posted row ${next.id} as pin ${pinId}`);
  } catch (err) {
    const message = redactSecrets(err.message || err);
    log("Run failed:", message);
    return new Response(`Run failed: ${message}`, { status: 500 });
  }
};
