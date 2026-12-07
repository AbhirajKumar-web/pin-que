// Scheduled function: generates missing content and posts one Pending or Approved row.
// Schedule: 30 3,8,15 * * * UTC (configured in netlify.toml).
// Dry-run mode is enabled unless explicitly disabled.

import generatePin from "./generate-pin.mjs";
import { getRows, redactSecrets, updateRow } from "../lib/sheet.mjs";

const DRY_RUN = String(process.env.DRY_RUN || "true").toLowerCase() !== "false";
const REQUIRE_APPROVAL = String(process.env.REQUIRE_APPROVAL || "false").toLowerCase() === "true";
const PINTEREST_BASE =
  process.env.PINTEREST_ENV === "production"
    ? "https://api.pinterest.com"
    : "https://api-sandbox.pinterest.com";
const TIMEOUT_MS = 10000;
const STUCK_MINUTES = 20;
const FUNCTION_DEADLINE_MS = 27000;

const log = (...args) => console.log("[post-pin]", ...args);
const status = (row) => String(row.status || "").trim().toLowerCase();
const text = (value) => String(value == null ? "" : value).trim();
const remainingBudgetMs = (startedAt, reserveMs = 0) => {
  const remaining = FUNCTION_DEADLINE_MS - (Date.now() - startedAt) - reserveMs;
  if (remaining <= 0) throw new Error("Posting timed out before the next request could start");
  return remaining;
};
const remainingTimeoutMs = (startedAt, reserveMs = 0) =>
  Math.min(TIMEOUT_MS, remainingBudgetMs(startedAt, reserveMs));

function parsePinImageUrls(value) {
  const seen = new Set();
  return String(value == null ? "" : value)
    .split(/[\r\n,]+/)
    .map((url) => url.trim())
    .filter((url) => {
      if (!url || seen.has(url)) return false;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      } catch {
        return false;
      }
      seen.add(url);
      return true;
    })
    .slice(0, 5);
}

function parseSourceImages(value) {
  const seen = new Set();
  return String(value == null ? "" : value)
    .split(/[\s,]+/)
    .map((url) => url.trim())
    .filter((url) => {
      if (!url || seen.has(url)) return false;
      try {
        if (new URL(url).protocol !== "https:") return false;
      } catch {
        return false;
      }
      seen.add(url);
      return true;
    })
    .slice(0, 4);
}

async function pinterest(url, token, startedAt, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(remainingTimeoutMs(startedAt, 3000)),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(
      redactSecrets(`Pinterest ${response.status}: ${data.message || "request failed"}`)
    );
    error.status = response.status;
    throw error;
  }
  return data;
}

async function getAccessToken(startedAt) {
  const {
    PINTEREST_CLIENT_ID: id,
    PINTEREST_CLIENT_SECRET: secret,
    PINTEREST_REFRESH_TOKEN: refresh,
    PINTEREST_ACCESS_TOKEN: access,
  } = process.env;

  if (id && secret && refresh) {
    const response = await fetch(`${PINTEREST_BASE}/v5/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
      signal: AbortSignal.timeout(remainingTimeoutMs(startedAt, 8000)),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      throw new Error(
        redactSecrets(`Pinterest token refresh failed (${response.status}): ${data.message || "no message"}`)
      );
    }
    return data.access_token;
  }
  if (access) return access;
  throw new Error(
    "No Pinterest credentials set. Set PINTEREST_ACCESS_TOKEN, or PINTEREST_CLIENT_ID + PINTEREST_CLIENT_SECRET + PINTEREST_REFRESH_TOKEN."
  );
}

async function findBoardId(token, boardValue, startedAt) {
  const wanted = String(boardValue).trim();
  if (/^\d+$/.test(wanted)) return wanted;
  const lookup = async () => {
    let bookmark;
    for (let page = 0; page < 5; page++) {
      const url = new URL(`${PINTEREST_BASE}/v5/boards`);
      url.searchParams.set("page_size", "250");
      if (bookmark) url.searchParams.set("bookmark", bookmark);
      const data = await pinterest(url, token, startedAt);
      const hit = (data.items || []).find(
        (board) => String(board.name).trim().toLowerCase() === wanted.toLowerCase()
      );
      if (hit) return String(hit.id);
      bookmark = data.bookmark;
      if (!bookmark) break;
    }
    return null;
  };

  const existingId = await lookup();
  if (existingId) return existingId;

  try {
    const created = await pinterest(`${PINTEREST_BASE}/v5/boards`, token, startedAt, {
      method: "POST",
      body: JSON.stringify({ name: wanted }),
    });
    if (!created.id) throw new Error(`Pinterest did not return an ID for board "${wanted}"`);
    return String(created.id);
  } catch (error) {
    if (error.status === 409) {
      const racedId = await lookup();
      if (racedId) return racedId;
    }
    throw error;
  }
}

function normalizeLink(link) {
  const trimmed = String(link).trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function validate(row, imageUrls) {
  const missing = ["ai_title", "ai_description", "affiliate_link", "board"].filter(
    (key) => !text(row[key])
  );
  if (missing.length) return `Missing fields: ${missing.join(", ")}`;
  if (!imageUrls.length) return "No valid image URLs are available";
  return null;
}

async function rescueStuckRows(rows, startedAt) {
  const cutoff = Date.now() - STUCK_MINUTES * 60 * 1000;
  const stuck = rows
    .filter((row) => status(row) === "processing")
    .filter((row) => {
      const updated = Date.parse(row.updated_at);
      return !Number.isNaN(updated) && updated < cutoff;
    })
    .slice(0, 3);
  for (const row of stuck) {
    log(`Row ${row.id} stuck on Processing, marking Failed`);
    await updateRow({
      id: row.id,
      status: "Failed",
      fail_reason: "Timed out while processing. Check Pinterest before retrying.",
      updated_at: new Date().toISOString(),
    }, { timeoutMs: remainingTimeoutMs(startedAt, 18000) });
  }
}

async function generateMissingContent(row, deadlineMs, persist) {
  const token = process.env.ADMIN_PASSWORD;
  if (!token) throw new Error("ADMIN_PASSWORD is required for automatic content generation");
  const request = new Request("http://localhost/.netlify/functions/generate-pin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, id: row.id }),
  });
  const response = await generatePin(request, { deadlineMs, persist });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.error) {
    throw new Error(result.error || `Automatic content generation failed (${response.status})`);
  }
  return result;
}

function createPinPayload(row, imageUrls, boardId, sourceImages) {
  const link = normalizeLink(row.affiliate_link);
  const title = String(row.ai_title).slice(0, 100);
  const description = String(row.ai_description).slice(0, 800);
  const mediaSource = imageUrls.length > 1
    ? {
      source_type: "multiple_image_urls",
      url: imageUrls,
      items: imageUrls.map(() => ({ title, description, link })),
    }
    : { source_type: "image_url", url: imageUrls[0] };
  return {
    board_id: boardId,
    title,
    description,
    link,
    media_source: mediaSource,
    fallback_image_url: sourceImages[0] || imageUrls[0],
  };
}

function pinterestBody(payload) {
  const { fallback_image_url: _fallbackImageUrl, ...body } = payload;
  return body;
}

function singleImagePayload(payload) {
  const body = pinterestBody(payload);
  return {
    ...body,
    media_source: { source_type: "image_url", url: payload.fallback_image_url },
  };
}

async function markFailed(row, reason, startedAt) {
  const cleanReason = redactSecrets(reason).replace(/\s+/g, " ").slice(0, 300);
  await updateRow({
    id: row.id,
    status: "Failed",
    fail_reason: cleanReason,
    updated_at: new Date().toISOString(),
  }, { timeoutMs: remainingTimeoutMs(startedAt, 500) });
  return cleanReason;
}

export async function runPostPin() {
  const startedAt = Date.now();
  let claimedRow = null;
  try {
    const rows = await getRows({ timeoutMs: remainingTimeoutMs(startedAt, 20000) });
    if (!DRY_RUN) await rescueStuckRows(rows, startedAt);

    const eligible = rows.filter((row) => {
      const currentStatus = status(row);
      return REQUIRE_APPROVAL
        ? currentStatus === "approved"
        : currentStatus === "pending" || currentStatus === "approved";
    });
    const next = DRY_RUN && !REQUIRE_APPROVAL
      ? eligible.find((row) => status(row) === "pending") || eligible[0]
      : eligible[0];
    if (!next) {
      log("No eligible rows. Nothing to post.");
      return new Response("Nothing to post");
    }
    claimedRow = next;

    // Dry runs leave row status unchanged; live runs claim the row before AI work.
    if (!DRY_RUN) {
      await updateRow({
        id: next.id,
        status: "Processing",
        fail_reason: "",
        updated_at: new Date().toISOString(),
      }, { timeoutMs: remainingTimeoutMs(startedAt, 18000) });
      next.status = "Processing";
    }

    let copyProvider = "existing";
    let hookText = null;
    let coverGenerated = false;
    let coverUrl = null;
    let coverSkippedReason = null;
    const needsGeneration = !text(next.ai_title) ||
      !text(next.ai_description) ||
      parsePinImageUrls(next.image).length === 0 ||
      !text(next.board) ||
      text(next.board).toLowerCase() === "home decor" ||
      Boolean(text(next.angle));
    if (needsGeneration) {
      const generated = await generateMissingContent(
        next,
        Math.min(
          DRY_RUN ? 25000 : 20000,
          remainingBudgetMs(startedAt, DRY_RUN ? 1000 : 8000)
        ),
        !DRY_RUN
      );
      next.ai_title = generated.ai_title || next.ai_title;
      next.ai_description = generated.ai_description || next.ai_description;
      next.image = generated.image || next.image;
      next.board = generated.board || next.board;
      copyProvider = generated.copy_provider || "unknown";
      hookText = generated.hook_text || null;
      coverGenerated = Boolean(generated.cover_generated);
      coverUrl = generated.cover_url || null;
      coverSkippedReason = generated.cover_skipped_reason || null;
    }

    const imageUrls = parsePinImageUrls(next.image);
    const problem = validate(next, imageUrls);
    if (problem) {
      if (!DRY_RUN) await markFailed(next, problem, startedAt);
      return new Response(`Row ${next.id} failed validation: ${problem}`, { status: 400 });
    }

    const sourceImages = parseSourceImages(next.source_image);
    const pinterestToken = DRY_RUN ? "" : await getAccessToken(startedAt);
    const boardId = DRY_RUN ? String(next.board) : await findBoardId(pinterestToken, next.board, startedAt);
    const payload = createPinPayload(next, imageUrls, boardId, sourceImages);
    const body = pinterestBody(payload);

    if (DRY_RUN) {
      log("DRY RUN. Would post:\n" + JSON.stringify({
        id: next.id,
        copy_provider: copyProvider,
        hook_text: hookText,
        cover_generated: coverGenerated,
        cover_url: coverUrl,
        cover_skipped_reason: coverSkippedReason,
        image_urls: imageUrls,
        pinterest_payload: body,
        execution_ms: Date.now() - startedAt,
      }, null, 2));
      return new Response(`Dry run: would post row ${next.id}`);
    }

    let pin;
    try {
      pin = await pinterest(`${PINTEREST_BASE}/v5/pins`, pinterestToken, startedAt, {
        method: "POST",
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (body.media_source.source_type !== "multiple_image_urls" || error.status !== 400) {
        throw error;
      }
      const fallbackBody = singleImagePayload(payload);
      log(`Carousel rejected for row ${next.id}; retrying with the first Amazon product image`);
      pin = await pinterest(`${PINTEREST_BASE}/v5/pins`, pinterestToken, startedAt, {
        method: "POST",
        body: JSON.stringify(fallbackBody),
      });
    }

    await updateRow({
      id: next.id,
      status: "Posted",
      fail_reason: "",
      ai_title: next.ai_title,
      ai_description: next.ai_description,
      image: next.image,
      updated_at: new Date().toISOString(),
    }, { timeoutMs: remainingTimeoutMs(startedAt, 500) });
    log(`Posted row ${next.id} as pin ${pin.id}`);
    return new Response(`Posted row ${next.id} as pin ${pin.id}`);
  } catch (error) {
    const reason = redactSecrets(error && (error.message || error) || "Posting failed")
      .replace(/\s+/g, " ")
      .slice(0, 300);
    if (claimedRow && !DRY_RUN) {
      try {
        await markFailed(claimedRow, reason, startedAt);
      } catch (sheetError) {
        log(`Could not mark row ${claimedRow.id} Failed: ${redactSecrets(sheetError.message || sheetError)}`);
      }
    }
    log(claimedRow ? `Row ${claimedRow.id} failed: ${reason}` : `Run failed: ${reason}`);
    return new Response(`Row ${claimedRow ? claimedRow.id + " " : ""}failed: ${reason}`, { status: 500 });
  }
}

export default async (req) => {
  let event;
  try {
    event = await req.json();
  } catch {
    return new Response("Invalid scheduled event", { status: 400 });
  }
  if (!event || !event.next_run) {
    return new Response("This function is invoked by its schedule", { status: 405 });
  }
  return runPostPin();
};
