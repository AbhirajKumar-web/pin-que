// Scheduled function: generates missing content and posts one Pending or Approved row via Make.com.
// Schedule: 30 3,8,15 * * * UTC (configured in netlify.toml).
// Dry-run mode is enabled unless DRY_RUN=false in Netlify environment variables.

import generatePin from "./generate-pin.mjs";
import { getRows, redactSecrets, updateRow } from "../lib/sheet.mjs";

const DRY_RUN = String(process.env.DRY_RUN || "true").toLowerCase() !== "false";
const REQUIRE_APPROVAL = String(process.env.REQUIRE_APPROVAL || "false").toLowerCase() === "true";
const TIMEOUT_MS = 10000;
const BACKGROUND_TIMEOUT_MS = 25000;
const STUCK_MINUTES = 20;
const FUNCTION_DEADLINE_MS = 27000;
const BACKGROUND_FUNCTION_DEADLINE_MS = 180000;
const LEGACY_BOARDS = new Set([
  "home decor",
  "ideas",
  "aesthetic bedroom decor",
  "budget hostel room decor",
  "desk setup finds",
  "unique gift ideas",
  "kitchen finds",
  "indian home decor",
]);

const log = (...args) => console.log("[post-pin]", ...args);
const status = (row) => String(row.status || "").trim().toLowerCase();
const text = (value) => String(value == null ? "" : value).trim();
const remainingBudgetMs = (startedAt, reserveMs = 0, background = false) => {
  const deadline = background ? BACKGROUND_FUNCTION_DEADLINE_MS : FUNCTION_DEADLINE_MS;
  const remaining = deadline - (Date.now() - startedAt) - reserveMs;
  if (remaining <= 0) throw new Error("Posting timed out before the next request could start");
  return remaining;
};
const remainingTimeoutMs = (startedAt, reserveMs = 0, background = false) =>
  Math.min(
    background ? BACKGROUND_TIMEOUT_MS : TIMEOUT_MS,
    remainingBudgetMs(startedAt, reserveMs, background)
  );
const isLegacyOrMissingBoard = (board) => {
  const normalized = text(board).toLowerCase();
  return !normalized || LEGACY_BOARDS.has(normalized);
};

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

async function rescueStuckRows(rows, startedAt, background) {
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
    await updateRow(
      {
        id: row.id,
        status: "Failed",
        fail_reason: "Timed out while processing. Check Pinterest before retrying.",
        updated_at: new Date().toISOString(),
      },
      { timeoutMs: remainingTimeoutMs(startedAt, 18000, background) }
    );
  }
}

async function generateMissingContent(row, deadlineMs, persist, background) {
  const token = process.env.ADMIN_PASSWORD;
  if (!token) throw new Error("ADMIN_PASSWORD is required for automatic content generation");
  const request = new Request("http://localhost/.netlify/functions/generate-pin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, id: row.id }),
  });
  const response = await generatePin(request, {
    deadlineMs,
    persist,
    background,
    skipFallbackReserve: true,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.error) {
    throw new Error(result.error || `Automatic content generation failed (${response.status})`);
  }
  return result;
}

function createMakePayload(row, imageUrls, sourceImages) {
  return {
    id: String(row.id),
    title: String(row.ai_title).slice(0, 100),
    description: String(row.ai_description).slice(0, 800),
    link: normalizeLink(row.affiliate_link),
    image_url: imageUrls[0],
    image_urls: imageUrls,
    board: String(row.board).trim(),
    fallback_image_url: sourceImages[0] || imageUrls[0],
  };
}

function webhookBody(payload) {
  const { fallback_image_url: _fallback, ...body } = payload;
  return body;
}

async function postToMake(webhookUrl, body, startedAt, background) {
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(remainingTimeoutMs(startedAt, 3000, background)),
  });
  const raw = await response.text().catch(() => "");
  let parsed = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = { message: raw };
  }
  if (!response.ok) {
    const error = new Error(
      redactSecrets(`Make webhook ${response.status}: ${parsed.message || raw || "request failed"}`)
    );
    error.status = response.status;
    throw error;
  }
  return parsed;
}

async function markFailed(row, reason, startedAt, background) {
  const cleanReason = redactSecrets(reason).replace(/\s+/g, " ").slice(0, 300);
  await updateRow(
    {
      id: row.id,
      status: "Failed",
      fail_reason: cleanReason,
      updated_at: new Date().toISOString(),
    },
    { timeoutMs: remainingTimeoutMs(startedAt, 500, background) }
  );
  return cleanReason;
}

export async function runPostPin({ background = false } = {}) {
  const startedAt = Date.now();
  let claimedRow = null;
  try {
    const rows = await getRows({ timeoutMs: remainingTimeoutMs(startedAt, 20000, background) });
    if (!DRY_RUN) await rescueStuckRows(rows, startedAt, background);

    const eligible = rows.filter((row) => {
      const currentStatus = status(row);
      return REQUIRE_APPROVAL
        ? currentStatus === "approved"
        : currentStatus === "pending" || currentStatus === "approved";
    });
    const next =
      DRY_RUN && !REQUIRE_APPROVAL
        ? eligible.find((row) => status(row) === "pending") || eligible[0]
        : eligible[0];
    if (!next) {
      log("No eligible rows. Nothing to post.");
      return new Response("Nothing to post");
    }
    claimedRow = next;

    // Dry runs leave row status unchanged; live runs claim the row before AI work.
    if (!DRY_RUN) {
      await updateRow(
        {
          id: next.id,
          status: "Processing",
          fail_reason: "",
          updated_at: new Date().toISOString(),
        },
        { timeoutMs: remainingTimeoutMs(startedAt, 18000, background) }
      );
      next.status = "Processing";
    }

    let copyProvider = "existing";
    let hookText = null;
    let coverGenerated = false;
    let coverUrl = null;
    let coverSkippedReason = null;
    const needsGeneration =
      !text(next.ai_title) ||
      !text(next.ai_description) ||
      parsePinImageUrls(next.image).length === 0 ||
      isLegacyOrMissingBoard(next.board) ||
      Boolean(text(next.angle));
    if (needsGeneration) {
      const generated = await generateMissingContent(
        next,
        Math.min(
          background ? 120000 : DRY_RUN ? 26000 : 23000,
          remainingBudgetMs(startedAt, 4000, background)
        ),
        !DRY_RUN,
        background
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
      if (!DRY_RUN) await markFailed(next, problem, startedAt, background);
      return new Response(`Row ${next.id} failed validation: ${problem}`, { status: 400 });
    }

    const sourceImages = parseSourceImages(next.source_image);
    const payload = createMakePayload(next, imageUrls, sourceImages);
    const body = webhookBody(payload);

    if (DRY_RUN) {
      log(
        "DRY RUN. Would send to Make:\n" +
          JSON.stringify(
            {
              id: next.id,
              copy_provider: copyProvider,
              hook_text: hookText,
              cover_generated: coverGenerated,
              cover_url: coverUrl,
              cover_skipped_reason: coverSkippedReason,
              image_urls: imageUrls,
              make_payload: body,
              execution_ms: Date.now() - startedAt,
            },
            null,
            2
          )
      );
      return new Response(`Dry run: would post row ${next.id}`);
    }

    const webhookUrl = text(process.env.MAKE_WEBHOOK_URL);
    if (!webhookUrl) {
      throw new Error("MAKE_WEBHOOK_URL is not set in Netlify environment variables.");
    }

    let result;
    try {
      result = await postToMake(webhookUrl, body, startedAt, background);
    } catch (error) {
      if (!payload.fallback_image_url || payload.fallback_image_url === body.image_url) {
        throw error;
      }
      log(`Primary image failed for row ${next.id}; retrying Make webhook with fallback source image`);
      result = await postToMake(
        webhookUrl,
        { ...body, image_url: payload.fallback_image_url },
        startedAt,
        background
      );
    }

    await updateRow(
      {
        id: next.id,
        status: "Posted",
        fail_reason: "",
        ai_title: next.ai_title,
        ai_description: next.ai_description,
        image: next.image,
        board: next.board,
        updated_at: new Date().toISOString(),
      },
      { timeoutMs: remainingTimeoutMs(startedAt, 500, background) }
    );
    const pinRef = result.pin_id || result.id || "sent-to-make";
    log(`Posted row ${next.id} via Make (${pinRef})`);
    return new Response(`Posted row ${next.id} via Make (${pinRef})`);
  } catch (error) {
    const reason = redactSecrets((error && (error.message || error)) || "Posting failed")
      .replace(/\s+/g, " ")
      .slice(0, 300);
    if (claimedRow && !DRY_RUN) {
      try {
        await markFailed(claimedRow, reason, startedAt, background);
      } catch (sheetError) {
        log(
          `Could not mark row ${claimedRow.id} Failed: ${redactSecrets(
            sheetError.message || sheetError
          )}`
        );
      }
    }
    log(claimedRow ? `Row ${claimedRow.id} failed: ${reason}` : `Run failed: ${reason}`);
    return new Response(`Row ${claimedRow ? claimedRow.id + " " : ""}failed: ${reason}`, {
      status: 500,
    });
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