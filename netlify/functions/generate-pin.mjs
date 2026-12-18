import opentype from "opentype.js";
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getRows, redactSecrets, updateRow } from "../lib/sheet.mjs";

const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";
const NVIDIA_API = "https://integrate.api.nvidia.com/v1/chat/completions";
const IMGBB_API = "https://api.imgbb.com/1/upload";
const REQUEST_TIMEOUT_MS = 10000;
const LLM_TIMEOUT_MS = 8000;
const FUNCTION_DEADLINE_MS = 25000;
const FALLBACK_RESERVE_MS = 1500;
const SHEET_UPDATE_RESERVE_MS = 1500;
const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
const COVER_FONT_PATH = resolve(process.cwd(), "netlify", "functions", "fonts", "Inter-Variable.ttf");
const COVER_BACKGROUND = "#F5F1EB";
const DESCRIPTION_DISCLOSURE = "#ad As an Amazon Associate I earn from qualifying purchases.";
const DESCRIPTION_CTA = "Tap Visit to check today's price on Amazon.";
const ALLOWED_BOARDS = [
  "Indian Bedroom Wall Decor",
  "Cozy Room Lighting & Fairy Lights",
  "Aesthetic Desk Setup India",
  "Budget Amazon Finds Under ₹999",
  "Aesthetic Amazon Home Finds",
];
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
const BANNED_COPY_PHRASES = [
  "cozy room vibes",
  "elevate your space",
  "transform your space",
  "budget room decor india",
  "must-have",
  "instant wall",
  "instant room",
  "instant makeover",
  "instant glow",
  "wall vibes",
  "room glow",
  "swipe to see",
];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const text = (value) => String(value == null ? "" : value).trim();
const status = (row) => text(row.status).toLowerCase();

function parseKeys(val) {
  return String(val == null ? "" : val)
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
}

function safeErrorMessage(error) {
  return redactSecrets(error && (error.message || error) || "Provider request failed");
}

function addTimeoutStep(step, error) {
  const message = safeErrorMessage(error);
  if (!/timeout|timed out|aborted|deadline elapsed|\b504\b/i.test(message) || message.startsWith(`${step}:`)) {
    return error;
  }
  const wrapped = new Error(`${step}: ${message}`);
  if (error && error.service) wrapped.service = error.service;
  if (error && error.status) wrapped.status = error.status;
  return wrapped;
}

function serviceNameForUrl(value) {
  let hostname;
  try {
    hostname = new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (hostname === "generativelanguage.googleapis.com") return "Gemini";
  if (hostname === "openrouter.ai") return "OpenRouter";
  if (hostname === "integrate.api.nvidia.com") return "NVIDIA NIM";
  if (hostname === "api.imgbb.com") return "ImgBB";
  if (hostname === "freeimage.host" || hostname.endsWith(".freeimage.host")) return "Freeimage.host";
  if (hostname === "catbox.moe" || hostname.endsWith(".catbox.moe")) return "Catbox.moe";
  if (hostname.endsWith("amazon.com") || hostname.endsWith("media-amazon.com")) return "Amazon image";
  return null;
}

function serviceNameForError(error, message) {
  if (error && error.service) return error.service;
  if (/sheet api/i.test(message)) return "Google Sheets";
  const serviceMatch = message.match(/\b(Gemini|OpenRouter|NVIDIA NIM|ImgBB|Freeimage\.host|Catbox\.moe|Cloudinary|Amazon image)\b/i);
  return serviceMatch ? serviceMatch[1] : null;
}

async function tryKeys(keys, provider, requestWithKey) {
  if (!keys.length) throw new Error(`${provider} API key is not configured`);
  const start = Math.floor(Math.random() * keys.length);
  const failures = [];
  for (let offset = 0; offset < keys.length; offset++) {
    const key = keys[(start + offset) % keys.length];
    try {
      return await requestWithKey(key);
    } catch (error) {
      failures.push(safeErrorMessage(error));
    }
  }
  throw new Error(`${provider} failed with all ${keys.length} configured keys: ${failures.join("; ")}`);
}

function validHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function parseSourceImageUrls(value, limit = 4) {
  const seen = new Set();
  return String(value == null ? "" : value)
    .split(/[\s,]+/)
    .map((url) => url.trim())
    .filter((url) => {
      if (!url || seen.has(url) || !validHttpUrl(url)) return false;
      if (new URL(url).protocol !== "https:") return false;
      seen.add(url);
      return true;
    })
    .slice(0, limit);
}

function parsePinImageUrls(value) {
  const seen = new Set();
  return String(value == null ? "" : value)
    .split(/[\r\n,]+/)
    .map((url) => url.trim())
    .filter((url) => {
      if (!url || seen.has(url) || !validHttpUrl(url)) return false;
      seen.add(url);
      return true;
    })
    .slice(0, 5);
}

function hostedCoverUrl(value) {
  const firstUrl = parsePinImageUrls(value)[0];
  if (!firstUrl) return null;
  try {
    const url = new URL(firstUrl);
    return url.protocol === "https:" &&
      ["i.ibb.co", "iili.io", "files.catbox.moe"].includes(url.hostname.toLowerCase())
      ? firstUrl
      : null;
  } catch {
    return null;
  }
}

function isLegacyOrMissingBoard(boardValue) {
  const normalized = text(boardValue).toLowerCase();
  return !normalized || LEGACY_BOARDS.has(normalized);
}

function missingContent(row) {
  return Boolean(text(row.angle)) ||
    !text(row.ai_title) ||
    !text(row.ai_description) ||
    !parsePinImageUrls(row.image).length ||
    isLegacyOrMissingBoard(row.board);
}

function fallbackBoard(row) {
  const context = `${text(row.angle)} ${text(row.product)}`.toLowerCase();
  if (/\blamp\b|\blight\b|\bfairy\b|\bstring\b|\bneon\b|\bsunset\b|\bdiya\b|\blantern\b|\bled\b/.test(context)) {
    return "Cozy Room Lighting & Fairy Lights";
  }
  if (/\bdesk\b|\bworkspace\b|\bstudy\b|\bkeyboard\b|\bmonitor\b|\borganizer\b|\btable\b|\bplant\b/.test(context)) {
    return "Aesthetic Desk Setup India";
  }
  if (/\bwall\b|\bposter\b|\bframe\b|\bsticker\b|\bvine\b|\bgarland\b|\bhanging\b|\bclock\b|\bmirror\b|\bpainting\b|\btapestry\b/.test(context)) {
    return "Indian Bedroom Wall Decor";
  }
  if (/\bhostel\b|\bdorm\b|\bbudget\b|\bunder\s*₹?\d+|\baffordable\b/.test(context)) {
    return "Budget Amazon Finds Under ₹999";
  }
  return "Aesthetic Amazon Home Finds";
}

function selectBoard(value, row) {
  const existingBoard = text(row.board);
  if (existingBoard && !isLegacyOrMissingBoard(existingBoard)) {
    const exactMatch = ALLOWED_BOARDS.find((board) => board.toLowerCase() === existingBoard.toLowerCase());
    if (exactMatch) return exactMatch;
  }
  const requestedBoard = text(value && value.board).toLowerCase();
  return ALLOWED_BOARDS.find((board) => board.toLowerCase() === requestedBoard) || fallbackBoard(row);
}

function remainingTimeoutMs(startedAt, deadlineMs = FUNCTION_DEADLINE_MS, step = "generation") {
  const remaining = deadlineMs - (Date.now() - startedAt);
  if (remaining <= 0) throw new Error(`${step}: generation deadline elapsed before the request could start`);
  return remaining;
}

function normalizeDescription(value, product) {
  const disclosureWithoutPeriod = DESCRIPTION_DISCLOSURE.replace(/\.$/, "");
  const source = text(value).replace(
    new RegExp(
      "\\s*" + disclosureWithoutPeriod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\.?$",
      "i"
    ),
    ""
  ).replace(/#[A-Za-z0-9_]+/g, " ").trim();
  const sentences = (source.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [])
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  const lastSentence = sentences[sentences.length - 1] || "";
  const hasCallToAction = /^(?:tap|click|check|shop|see)\b/i.test(lastSentence) &&
    /(?:amazon|price|visit)\b/i.test(lastSentence);
  const callToAction = hasCallToAction
    ? sentences.pop().slice(0, 100).replace(/[.!?]*$/, ".")
    : DESCRIPTION_CTA;
  let body = sentences.slice(0, 2).join(" ").trim();
  if (!body) body = `Upgrade your Indian bedroom or desk with this ${product} available on Amazon India.`;
  if (!/[.!?]$/.test(body)) body += ".";

  const maxBodyLength = 500 - DESCRIPTION_DISCLOSURE.length - callToAction.length - 2;
  if (body.length > maxBodyLength) {
    const clipped = body.slice(0, maxBodyLength - 1);
    const wordBoundary = clipped.lastIndexOf(" ");
    body = `${(wordBoundary > 0 ? clipped.slice(0, wordBoundary) : clipped).replace(/[,.!?;:]$/, "").trim()}.`;
  }
  return `${body} ${callToAction} ${DESCRIPTION_DISCLOSURE}`;
}

function imagePrompt(row) {
  return [
    "Create a crisp, realistic editorial interior photograph in a vertical 2:3 composition.",
    "Shot on a 50mm prime lens with natural directional window light or warm practical tungsten lighting.",
    `Feature this product: ${text(row.product)}.`,
    `Style it in a clean modern Indian bedroom, desk, or living corner suited to the "${text(row.board) || "Aesthetic Amazon Home Finds"}" board.`,
    "Show rich, realistic wood grain, linen, plaster, and matte ceramic textures with sharp focus on the styled product.",
    "Leave clean negative space in the bottom third for a separate typography overlay.",
    "No baked-in text, lettering, logos, watermarks, borders, or collage panels; avoid heavy bokeh over the subject, neon tropes, and plastic AI-glow lighting.",
  ].join(" ");
}

function containsBannedCopy(value) {
  const lowered = text(value).toLowerCase();
  return BANNED_COPY_PHRASES.some((phrase) => lowered.includes(phrase));
}

function fallbackHookText(product) {
  const cleaned = text(product)
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^A-Za-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((word) => word && !/^(for|with|and|the|of|in|by|set|pack)$/i.test(word))
    .slice(0, 4)
    .join(" ")
    .toUpperCase();
  const words = cleaned.split(" ").filter(Boolean);
  if (words.length >= 2) return cleaned;
  return "AESTHETIC HOME DECOR FIND";
}

function normalizeTitle(value, product) {
  let title = text(value).replace(/\s*\|.*$/, "").replace(/\s+/g, " ").trim();
  if (!title || containsBannedCopy(title)) {
    title = `${product} for Indian Bedroom & Home Decor (Amazon Find)`;
  }
  if (title.length < 45) {
    title = `${title.replace(/[.!?]+$/, "")} — Amazon India Home Decor Find`;
  }
  return title.slice(0, 85).trimEnd();
}

function splitHookLines(hookText) {
  const words = text(hookText).split(/\s+/).filter(Boolean);
  if (words.length <= 1) return [words.join("")];
  const totalCharacters = words.reduce((sum, word) => sum + word.length, 0) + words.length - 1;
  const firstLine = [];
  let firstLineCharacters = 0;
  for (let index = 0; index < words.length - 1; index++) {
    const nextLength = firstLineCharacters + (firstLine.length ? 1 : 0) + words[index].length;
    if (firstLine.length && Math.abs(totalCharacters / 2 - firstLineCharacters) <= Math.abs(totalCharacters / 2 - nextLength)) {
      break;
    }
    firstLine.push(words[index]);
    firstLineCharacters = nextLength;
  }
  return [firstLine.join(" "), words.slice(firstLine.length).join(" ")];
}

let coverFontPromise;

async function getCoverFont() {
  if (!coverFontPromise) {
    coverFontPromise = (async () => {
      const bytes = await readFile(COVER_FONT_PATH);
      const arrayBuffer = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      );
      const font = opentype.parse(arrayBuffer);
      if (font.variation) font.variation.set({ wght: 700, opsz: 32 });
      return font;
    })();
  }
  return coverFontPromise;
}

function measureOutlineText(font, value, fontSize, tracking = 0) {
  let width = 0;
  const characters = Array.from(value);
  for (const [index, character] of characters.entries()) {
    width += font.charToGlyph(character).advanceWidth * fontSize / font.unitsPerEm;
    if (index < characters.length - 1) width += tracking;
  }
  return width;
}

function outlineText(font, value, fontSize, baseline, centerX, tracking = 0, fill = "#FFFFFF") {
  const characters = Array.from(value);
  const totalWidth = measureOutlineText(font, value, fontSize, tracking);
  let x = centerX - totalWidth / 2;
  const paths = [];
  for (const [index, character] of characters.entries()) {
    const glyph = font.charToGlyph(character);
    if (!/\s/.test(character)) {
      const path = glyph.getPath(x, baseline, fontSize).toPathData(2);
      if (path) paths.push(`<path d="${path}" fill="${fill}"/>`);
    }
    x += glyph.advanceWidth * fontSize / font.unitsPerEm;
    if (index < characters.length - 1) x += tracking;
  }
  return paths.join("\n");
}

export async function createCoverOverlaySvg(hookText) {
  const width = 1024;
  const height = 1536;
  const horizontalPadding = 88;
  const safeTextWidth = width - horizontalPadding * 2;
  const lines = splitHookLines(text(hookText).toUpperCase());
  const font = await getCoverFont();

  const kicker = "AMAZON INDIA FIND";
  const kickerSize = Math.min(
    22,
    22 * safeTextWidth / Math.max(1, measureOutlineText(font, kicker, 22, 3.2))
  );
  const kickerBaseline = lines.length === 1 ? 1170 : 1125;
  const kickerPaths = outlineText(font, kicker, kickerSize, kickerBaseline, width / 2, 3.2, "#F4C430");

  const headlinePaths = lines.map((line, index) => {
    const maxLineSize = lines.length === 1 ? 94 : 88;
    const fontSize = Math.min(maxLineSize, safeTextWidth / Math.max(1, measureOutlineText(font, line, 1)));
    const baseline = lines.length === 1 ? 1295 : index === 0 ? 1235 : 1345;
    return outlineText(font, line, fontSize, baseline, width / 2, 0, "#FFFFFF");
  }).join("\n");

  const ctaLabel = "TAP VISIT TO SHOP ON AMAZON";
  const ctaFontSize = Math.min(
    23,
    23 * (safeTextWidth - 80) / Math.max(1, measureOutlineText(font, ctaLabel, 23, 1.5))
  );
  const ctaTextWidth = measureOutlineText(font, ctaLabel, ctaFontSize, 1.5);
  const pillWidth = Math.min(safeTextWidth, Math.round(ctaTextWidth + 76));
  const pillHeight = 60;
  const pillX = Math.round((width - pillWidth) / 2);
  const pillY = 1405;
  const ctaBaseline = pillY + Math.round(pillHeight / 2 + ctaFontSize * 0.36);
  const ctaPaths = outlineText(font, ctaLabel, ctaFontSize, ctaBaseline, width / 2, 1.5, "#111111");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    "<defs>",
    '<linearGradient id="bottom-scrim" x1="0" y1="880" x2="0" y2="1536" gradientUnits="userSpaceOnUse">',
    '<stop offset="0" stop-color="#000000" stop-opacity="0"/>',
    '<stop offset="0.45" stop-color="#000000" stop-opacity="0.58"/>',
    '<stop offset="1" stop-color="#000000" stop-opacity="0.88"/>',
    "</linearGradient>",
    "</defs>",
    '<rect x="0" y="880" width="1024" height="656" fill="url(#bottom-scrim)"/>',
    kickerPaths,
    headlinePaths,
    `<rect x="${pillX}" y="${pillY}" width="${pillWidth}" height="${pillHeight}" rx="30" fill="#FFFFFF"/>`,
    ctaPaths,
    "</svg>",
  ].join("\n");
}

function contentText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(contentText).filter(Boolean).join("\n");
  }
  if (value && typeof value === "object") {
    if (typeof value.ai_title === "string" || typeof value.ai_description === "string") {
      return JSON.stringify(value);
    }
    for (const key of ["text", "content", "json", "output", "arguments"]) {
      if (value[key] !== undefined) {
        const nested = contentText(value[key]);
        if (nested) return nested;
      }
    }
    return JSON.stringify(value);
  }
  return text(value);
}

function parseJsonText(value, provider) {
  const cleaned = contentText(value).replace(/```(?:\s*json)?/gi, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}

  for (let start = cleaned.indexOf("{"); start !== -1; start = cleaned.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < cleaned.length; index++) {
      const character = cleaned[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === "\"") inString = false;
        continue;
      }
      if (character === "\"") inString = true;
      else if (character === "{") depth++;
      else if (character === "}" && --depth === 0) {
        try {
          const parsed = JSON.parse(cleaned.slice(start, index + 1));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch {}
        break;
      }
    }
  }
  throw new Error(`${provider} did not return valid JSON`);
}

function validateGeneratedCopy(value, row, provider) {
  const aiTitle = text(value && value.ai_title);
  const aiDescription = text(value && value.ai_description);
  const suppliedHook = text(value && value.hook_text).toUpperCase().replace(/\s+/g, " ");
  const hookWords = suppliedHook.split(" ").filter(Boolean);
  const hookText =
    hookWords.length >= 2 &&
    hookWords.length <= 5 &&
    /^[A-Z0-9 '-]+$/.test(suppliedHook) &&
    !containsBannedCopy(suppliedHook)
      ? suppliedHook
      : fallbackHookText(row.product);
  const suppliedCoverPrompt = text(value && value.cover_prompt);
  if (!aiTitle || !aiDescription || !suppliedCoverPrompt) {
    throw new Error(`${provider} response must include ai_title, ai_description, hook_text, and cover_prompt`);
  }
  const coverPrompt = [
    suppliedCoverPrompt.slice(0, 600),
    `Create a crisp, realistic editorial interior photograph of ${text(row.product)} in a clean modern Indian bedroom, desk, or living corner.`,
    "Vertical 2:3 aspect ratio, photographed on a 50mm prime lens with natural directional window light or warm practical tungsten lighting.",
    "Use rich, believable wood grain, linen, plaster, and matte ceramic textures; keep the styled product in sharp focus.",
    "Leave the bottom third as clean negative space for a separate typography overlay.",
    "Do not bake in text, lettering, logos, watermarks, or borders. Avoid heavy bokeh blur over the subject, neon tropes, and plastic AI-glow lighting.",
  ].join(" ");
  return {
    ai_title: normalizeTitle(aiTitle, text(row.product) || "Product"),
    ai_description: normalizeDescription(aiDescription, text(row.product)),
    hook_text: hookText,
    board: selectBoard(value, row),
    cover_prompt: coverPrompt.slice(0, 1800),
  };
}

function copyPrompt(row) {
  const angle = text(row.angle);
  return [
    "You are a Pinterest affiliate marketer targeting Indian home decor shoppers.",
    `Product: ${text(row.product)}`,
    `Creative angle: ${angle || "Highlight the exact product name and how it upgrades an Indian bedroom, desk, or home."}`,
    `Choose exactly one best-matching board for this product from: ${ALLOWED_BOARDS.join(", ")}.`,
    'Return only a strict JSON object with string fields "ai_title", "ai_description", "hook_text", "cover_prompt", and "board".',
    '"ai_title" must be 45 to 85 characters and front-load the exact product name in the first 35 characters (e.g. "3D Gold Butterfly Wall Stickers for Indian Bedroom Decor"). Do not use pipe separators or vague openers.',
    `"ai_description" must be 2 to 3 natural, readable sentences explaining what the product is and where to use it (Indian bedroom, hostel room, desk setup). End with "${DESCRIPTION_CTA}" followed by "${DESCRIPTION_DISCLOSURE}". Do not stuff hashtags.`,
    '"hook_text" must be 3 to 5 UPPERCASE words naming the EXACT physical product clearly (e.g. "3D GOLD BUTTERFLY STICKERS", "AUTUMN MAPLE LEAF GARLAND", "PHOTO CLIP FAIRY LIGHTS"). NEVER write vague phrases like "INSTANT WALL VIBES", "INSTANT ROOM MAKEOVER", "INSTANT GOLD WALL GLOW", or "SWIPE TO SEE PRODUCT".',
    '"ai_title" and "hook_text" must NEVER use clichés: "Cozy Room Vibes", "Elevate Your Space", "Transform Your Space", "Instant Wall", "Instant Room", "Instant Makeover", "Wall Vibes", or "Must-Have".',
    '"cover_prompt" must describe a crisp, realistic editorial interior photograph in vertical 2:3 aspect ratio, shot on a 50mm prime lens with natural directional window light or warm practical tungsten lighting. Include rich wood grain, linen, plaster, or matte ceramic textures and sharp focus on the styled product in a clean modern Indian bedroom, desk, or living corner. Leave clean negative space in the bottom third for a separate typography overlay. Explicitly forbid baked-in text, watermarks, heavy bokeh blur over the subject, neon tropes, and plastic AI-glow lighting.',
    angle ? `Make hook_text, ai_title, ai_description, and cover_prompt specifically reflect the "${angle}" angle.` : "",
  ].join("\n");
}

async function responseJson(response, provider) {
  const bodyText = await response.text();
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    data = null;
  }
  if (!response.ok) {
    const listedErrors = data && Array.isArray(data.errors)
      ? data.errors
        .map((item) => text(item && (item.message || item.code)))
        .filter(Boolean)
        .join("; ")
      : "";
    const detail = text(data && (data.error && (data.error.message || data.error) || data.message)) || listedErrors;
    const error = new Error(
      `${provider} request failed (${response.status})${detail ? `: ${detail}` : ""}`
    );
    error.service = provider;
    error.status = response.status;
    throw error;
  }
  if (!data) {
    const error = new Error(`${provider} returned invalid JSON`);
    error.service = provider;
    throw error;
  }
  return data;
}

async function generateWithNvidia(row, requestApi, key) {
  const response = await requestApi(NVIDIA_API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: process.env.NVIDIA_MODEL || "meta/llama-3.3-70b-instruct",
      messages: [
        { role: "system", content: "Return only a strict JSON object. Do not include markdown fences." },
        { role: "user", content: copyPrompt(row) },
      ],
      response_format: { type: "json_object" },
      temperature: 0.7,
      max_tokens: 700,
    }),
  });
  const data = await responseJson(response, "NVIDIA NIM");
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  return validateGeneratedCopy(parseJsonText(content, "NVIDIA NIM"), row, "NVIDIA NIM");
}

async function generateWithOpenRouter(row, requestApi, key) {
  const response = await requestApi("[https://openrouter.ai/api/v1/chat/completions](https://openrouter.ai/api/v1/chat/completions)", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "X-Title": "Pin Queue",
    },
    body: JSON.stringify({
      model: process.env.OPENROUTER_MODEL || "openrouter/free",
      messages: [
        { role: "system", content: "Return only a strict JSON object. Do not include markdown fences." },
        { role: "user", content: copyPrompt(row) },
      ],
      response_format: { type: "json_object" },
      temperature: 0.7,
      max_tokens: 1200,
    }),
  });
  const data = await responseJson(response, "OpenRouter");
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  return validateGeneratedCopy(parseJsonText(content, "OpenRouter"), row, "OpenRouter");
}

async function generateWithGemini(row, requestApi, key) {
  const response = await requestApi(
    `${GEMINI_API}/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: copyPrompt(row) }] }],
        generationConfig: {
          responseMimeType: "application/json",
          thinkingConfig: { thinkingBudget: 0 },
          maxOutputTokens: 512,
        },
      }),
    }
  );
  const data = await responseJson(response, "Gemini");
  const content = (data.candidates || [])
    .flatMap((candidate) => candidate.content && candidate.content.parts || [])
    .map((part) => part.text || "")
    .join("\n");
  return validateGeneratedCopy(parseJsonText(content, "Gemini"), row, "Gemini");
}

async function generateCopyAndPrompt(row, requestApi) {
  const failures = [];
  const geminiKeys = parseKeys(process.env.GEMINI_API_KEY);
  if (geminiKeys.length) {
    try {
      const copy = await tryKeys(
        geminiKeys,
        "Gemini",
        (key) => generateWithGemini(row, requestApi, key)
      );
      return { ...copy, provider: "Gemini" };
    } catch (error) {
      failures.push(`Gemini: ${safeErrorMessage(addTimeoutStep("llm_copy", error))}`);
    }
  }
  const openRouterKeys = parseKeys(process.env.OPENROUTER_API_KEY);
  if (openRouterKeys.length) {
    try {
      const copy = await tryKeys(
        openRouterKeys,
        "OpenRouter",
        (key) => generateWithOpenRouter(row, requestApi, key)
      );
      return { ...copy, provider: "OpenRouter" };
    } catch (error) {
      failures.push(`OpenRouter: ${safeErrorMessage(addTimeoutStep("llm_copy", error))}`);
    }
  }
  const nvidiaKeys = parseKeys(process.env.NVIDIA_API_KEY);
  if (nvidiaKeys.length) {
    try {
      const copy = await tryKeys(
        nvidiaKeys,
        "NVIDIA NIM",
        (key) => generateWithNvidia(row, requestApi, key)
      );
      return { ...copy, provider: "NVIDIA NIM" };
    } catch (error) {
      failures.push(`NVIDIA NIM: ${safeErrorMessage(addTimeoutStep("llm_copy", error))}`);
    }
  }
  if (!nvidiaKeys.length && !openRouterKeys.length && !geminiKeys.length) {
    throw new Error("Set GEMINI_API_KEY, OPENROUTER_API_KEY, or optionally NVIDIA_API_KEY to generate AI copy and an image prompt");
  }
  throw new Error(`AI copy generation failed. ${failures.join("; ")}`);
}

async function readLimitedBody(response, maxBytes, provider) {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${provider} image exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit`);
  }
  const reader = response.body && response.body.getReader();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error(`${provider} image exceeds the size limit`);
    return buffer;
  }
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`${provider} image exceeds the size limit`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

async function fetchReferenceImage(sourceImage, requestApi, reserveMs) {
  if (!validHttpUrl(sourceImage)) return null;
  const response = await requestApi(
    sourceImage,
    { method: "GET", redirect: "follow" },
    reserveMs
  );
  if (!response.ok) throw new Error(`Source image request failed (HTTP ${response.status})`);
  const contentType = text(response.headers.get("content-type")).split(";")[0].toLowerCase();
  if (!contentType.startsWith("image/")) throw new Error("Source image URL did not return an image");
  const bytes = await readLimitedBody(response, MAX_SOURCE_IMAGE_BYTES, "Source");
  if (!bytes.length) throw new Error("Source image was empty");
  return { bytes, mimeType: contentType };
}

async function hostImage(image, row, requestApi, reserveMs = SHEET_UPDATE_RESERVE_MS) {
  const extension = image.mimeType === "image/jpeg"
    ? ".jpg"
    : image.mimeType === "image/png"
      ? ".png"
      : "";
  const imageName = `pin-${text(row.id) || "generated"}${extension}`;
  let imgbbError = null;

  if (process.env.IMGBB_API_KEY) {
    try {
      const form = new FormData();
      form.set("key", process.env.IMGBB_API_KEY);
      form.set("image", image.bytes.toString("base64"));
      form.set("name", imageName);
      const response = await requestApi(IMGBB_API, { method: "POST", body: form }, reserveMs);
      const data = await responseJson(response, "ImgBB");
      const imageUrl = data.data && data.data.url;
      if (!validHttpUrl(imageUrl)) {
        throw new Error("ImgBB did not return a public HTTP(S) image URL");
      }
      if (
        image.mimeType === "image/jpeg" &&
        !new URL(imageUrl).pathname.toLowerCase().endsWith(".jpg")
      ) {
        throw new Error("ImgBB did not return a .jpg URL for the generated JPEG image");
      }
      return imageUrl;
    } catch (error) {
      imgbbError = error;
    }
  }

  const freeimageFailures = [];
  const freeimageKey = text(process.env.FREEIMAGE_API_KEY);
  try {
    if (!freeimageKey) {
      freeimageFailures.push("FREEIMAGE_API_KEY is not configured");
    } else {
      const freeimageForm = new FormData();
      const imageBlob = new Blob([image.bytes], { type: image.mimeType || "image/jpeg" });
      freeimageForm.set("key", freeimageKey);
      freeimageForm.set("action", "upload");
      freeimageForm.set("source", imageBlob, "cover.jpg");
      freeimageForm.set("format", "json");
      const response = await requestApi(
        "https://freeimage.host/api/1/upload",
        { method: "POST", body: freeimageForm },
        reserveMs
      );
      const rawResponse = await response.text();
      let data;
      try {
        data = JSON.parse(rawResponse);
      } catch {
        data = null;
      }
      if (!response.ok) {
        throw new Error(`Freeimage.host request failed (HTTP ${response.status}): ${rawResponse || "empty response"}`);
      }
      const imageUrl = data?.image?.url ||
        data?.image?.display_url ||
        data?.data?.image?.url ||
        data?.data?.image?.display_url;
      if (!validHttpUrl(imageUrl)) {
        throw new Error(
          `Freeimage.host did not return an image URL: ${rawResponse || "empty response"}`
        );
      }
      return imageUrl;
    }
  } catch (error) {
    freeimageFailures.push(safeErrorMessage(error));
  }

  try {
    const catboxForm = new FormData();
    const imageBlob = new Blob([image.bytes], { type: image.mimeType || "image/jpeg" });
    catboxForm.set("reqtype", "fileupload");
    catboxForm.set("fileToUpload", imageBlob, "cover.jpg");
    const response = await requestApi(
      "https://catbox.moe/user/api.php",
      { method: "POST", body: catboxForm },
      reserveMs
    );
    const hostedUrl = (await response.text()).trim();
    if (!response.ok) {
      throw new Error(`Catbox.moe request failed (HTTP ${response.status}): ${hostedUrl || "empty response"}`);
    }
    if (hostedUrl.startsWith("https://")) return hostedUrl;
    throw new Error(`Catbox.moe did not return an HTTPS image URL: ${hostedUrl || "empty response"}`);
  } catch (error) {
    const failures = [
      ...(imgbbError ? [`ImgBB: ${safeErrorMessage(imgbbError)}`] : []),
      ...freeimageFailures.map((failure) => `Freeimage.host: ${failure}`),
      `Catbox.moe: ${safeErrorMessage(error)}`,
    ];
    throw new Error(`Image hosting failed: ${failures.join("; ")}`);
  }
}

function isAmazonProductImage(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname.endsWith("amazon.com") || hostname.endsWith("media-amazon.com");
  } catch {
    return false;
  }
}

async function hasUniformCornerBackground(imageBytes, metadata) {
  if (!metadata.width || !metadata.height) return false;
  const patchSize = Math.max(1, Math.min(20, Math.floor(Math.min(metadata.width, metadata.height) * 0.025)));
  const regions = [
    { left: 0, top: 0 },
    { left: metadata.width - patchSize, top: 0 },
    { left: 0, top: metadata.height - patchSize },
    { left: metadata.width - patchSize, top: metadata.height - patchSize },
  ];
  const samples = await Promise.all(regions.map(async ({ left, top }) =>
    sharp(imageBytes)
      .extract({ left, top, width: patchSize, height: patchSize })
      .resize(1, 1, { fit: "fill" })
      .toColourspace("srgb")
      .ensureAlpha()
      .raw()
      .toBuffer()
  ));
  const reference = samples[0];
  return samples.every((sample) => {
    const colorDistance = Math.sqrt(
      (sample[0] - reference[0]) ** 2 +
      (sample[1] - reference[1]) ** 2 +
      (sample[2] - reference[2]) ** 2
    );
    return colorDistance <= 36 && sample[3] >= 220;
  });
}

async function createEditorialProductBase(image) {
  const metadata = await sharp(image.bytes).metadata();
  if (!metadata.width || !metadata.height) {
    throw new Error("Product image dimensions could not be read");
  }
  const aspectRatio = Math.min(metadata.width, metadata.height) /
    Math.max(metadata.width, metadata.height);
  const useNeutralCanvas = Boolean(metadata.hasAlpha) ||
    (aspectRatio >= 0.78 && await hasUniformCornerBackground(image.bytes, metadata));

  if (useNeutralCanvas) {
    const productImage = await sharp(image.bytes)
      .rotate()
      .resize(800, 970, { fit: "inside" })
      .png()
      .toBuffer();
    const productMetadata = await sharp(productImage).metadata();
    const left = Math.round((1024 - productMetadata.width) / 2);
    return sharp({
      create: {
        width: 1024,
        height: 1536,
        channels: 3,
        background: COVER_BACKGROUND,
      },
    })
      .composite([{ input: productImage, left, top: 140 }])
      .sharpen({ sigma: 0.55 })
      .jpeg({ quality: 90 })
      .toBuffer();
  }

  return sharp(image.bytes)
    .rotate()
    .resize(1024, 1536, { fit: "cover", position: "attention" })
    .modulate({ brightness: 1.02, saturation: 1.03 })
    .linear(1.02, -3)
    .sharpen({ sigma: 0.55 })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function createEditorialProductCover(image, hookText) {
  const baseImage = await createEditorialProductBase(image);
  const overlay = await createCoverOverlaySvg(hookText);
  return sharp(baseImage)
    .composite([{ input: Buffer.from(overlay) }])
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function createCarouselProductSlide(image) {
  const sourceBuffer = Buffer.isBuffer(image?.bytes) ? image.bytes : Buffer.from(image.bytes);
  const resized = await sharp(sourceBuffer)
    .rotate()
    .resize(920, 1380, { fit: "inside", withoutEnlargement: false })
    .toBuffer();

  return sharp({
    create: {
      width: 1024,
      height: 1536,
      channels: 4,
      background: COVER_BACKGROUND,
    },
  })
    .composite([{ input: resized, gravity: "center" }])
    .sharpen({ sigma: 0.45 })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function uploadProductImage(sourceUrl, row, index, requestApi) {
  try {
    const rawImage = await fetchReferenceImage(sourceUrl, requestApi, SHEET_UPDATE_RESERVE_MS);
    const normalizedImage = {
      bytes: await createCarouselProductSlide(rawImage),
      mimeType: "image/jpeg",
    };
    return {
      url: await hostImage(
        normalizedImage,
        { ...row, id: `${text(row.id) || "pin"}-product-${index + 1}` },
        requestApi,
        SHEET_UPDATE_RESERVE_MS
      ),
      provider: "Amazon image via ImgBB (1024x1536)",
      fallbackReason: null,
    };
  } catch (error) {
    return {
      url: sourceUrl,
      provider: "Amazon source image URL",
      fallbackReason: safeErrorMessage(addTimeoutStep("image_gen", error)),
    };
  }
}

async function generateHostedImages(row, generatedCopy, requestApi) {
  const sourceImageUrls = parseSourceImageUrls(row.source_image, 4);
  const existingImageUrls = parsePinImageUrls(row.image)
    .filter((url) => url !== hostedCoverUrl(row.image));
  const sourceUrls = sourceImageUrls.length
    ? sourceImageUrls
    : existingImageUrls.slice(0, 4);
  const coverSourceUrl = sourceImageUrls[0] ||
    existingImageUrls.find(isAmazonProductImage) ||
    existingImageUrls[0] ||
    "";
  const coverPromise = (async () => {
    if (!coverSourceUrl) {
      return { coverUrl: "", skippedReason: "No valid source product image URL was available" };
    }
    try {
      const composedCover = {
        bytes: await createEditorialProductCover(
          await fetchReferenceImage(coverSourceUrl, requestApi, SHEET_UPDATE_RESERVE_MS),
          generatedCopy.hook_text
        ),
        mimeType: "image/jpeg",
      };
      return {
        coverUrl: await hostImage(
          composedCover,
          { ...row, id: `${text(row.id) || "pin"}-cover` },
          requestApi,
          SHEET_UPDATE_RESERVE_MS
        ),
        skippedReason: null,
      };
    } catch (error) {
      return {
        coverUrl: "",
        skippedReason: `Real-product cover generation failed: ${safeErrorMessage(addTimeoutStep("image_gen", error))}`,
      };
    }
  })();
  const sourcePromises = sourceUrls.map((url, index) =>
    sourceImageUrls.length
      ? uploadProductImage(url, row, index, requestApi)
      : Promise.resolve({
        url,
        provider: "Existing product image URL",
        fallbackReason: null,
      })
  );
  const [coverResult, ...sourceResults] = await Promise.allSettled([
    coverPromise,
    ...sourcePromises,
  ]);
  const coverUrl = coverResult.status === "fulfilled" ? coverResult.value.coverUrl : "";
  const coverSkippedReason = coverResult.status === "fulfilled"
    ? coverResult.value.skippedReason
    : safeErrorMessage(coverResult.reason);

  const productResults = sourceResults.map((result, index) =>
    result.status === "fulfilled"
      ? result.value
      : {
        url: sourceUrls[index],
        provider: "Amazon source image URL",
        fallbackReason: safeErrorMessage(result.reason),
      }
  );
  const images = [
    ...(coverUrl ? [coverUrl] : []),
    ...productResults.map((result) => result.url),
  ].filter(Boolean).slice(0, 5);
  if (!images.length) {
    const reason = coverSkippedReason || "No valid source_image URLs were provided";
    throw new Error(`No usable pin images were produced: ${reason}`);
  }
  const hostedCount = Number(Boolean(coverUrl)) +
    productResults.filter((result) => result.provider.includes("ImgBB")).length;
  return {
    image: images.join("\n"),
    image_provider: [
      coverUrl ? "Amazon product image + Sharp + ImgBB cover" : "",
      hostedCount > Number(Boolean(coverUrl)) ? "Amazon product images via ImgBB" : "",
      productResults.some((result) => result.fallbackReason) ? "direct Amazon URL fallback" : "",
    ].filter(Boolean).join("; ") || "Amazon source images",
    cover_generated: Boolean(coverUrl),
    cover_url: coverUrl || null,
    cover_skipped_reason: coverSkippedReason,
    image_fallback_reasons: [
      ...(coverSkippedReason ? [coverSkippedReason] : []),
      ...productResults
        .filter((result) => result.fallbackReason)
        .map((result) => result.fallbackReason),
    ],
  };
}

async function parseRequestBody(req) {
  if (!req || typeof req.text !== "function") return { provided: false, body: null };
  const bodyText = await req.text();
  if (!bodyText.trim()) return { provided: false, body: null };
  try {
    return { provided: true, body: JSON.parse(bodyText) };
  } catch {
    throw new Error("Invalid JSON request body");
  }
}

export default async (req, options = {}) => {
  const startedAt = Date.now();
  const requestedDeadline = Number(options.deadlineMs);
  const deadlineMs = Number.isFinite(requestedDeadline) && requestedDeadline > 0
    ? Math.min(FUNCTION_DEADLINE_MS, requestedDeadline)
    : FUNCTION_DEADLINE_MS;
  try {
    if (req && req.method && req.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }
    const parsedRequest = await parseRequestBody(req);
    const body = parsedRequest.body;
    const scheduledInvocation = Boolean(
      parsedRequest.provided &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      body.next_run &&
      body.id == null
    );
    if (parsedRequest.provided && !scheduledInvocation && !process.env.ADMIN_PASSWORD) {
      return json({ error: "ADMIN_PASSWORD is not set" }, 500);
    }
    if (
      parsedRequest.provided &&
      !scheduledInvocation &&
      (!body || typeof body !== "object" || Array.isArray(body) || body.token !== process.env.ADMIN_PASSWORD)
    ) {
      return json({ error: "Unauthorized" }, 401);
    }

    let rows;
    try {
      rows = await getRows({
        timeoutMs: remainingTimeoutMs(startedAt, deadlineMs, "sheets_read"),
      });
    } catch (error) {
      throw addTimeoutStep("sheets_read", error);
    }
    const requireApproval = String(process.env.REQUIRE_APPROVAL || "false").toLowerCase() === "true";
    const row = body && body.id != null
      ? rows.find((item) => String(item.id) === String(body.id))
      : rows.find((item) => status(item) === "approved" && missingContent(item)) ||
        (!requireApproval
          ? rows.find((item) => status(item) === "pending" && missingContent(item))
          : null);
    if (!row) {
      if (body && body.id != null) return json({ error: `Row not found: ${body.id}` }, 404);
      return json({ ok: true, skipped: true, message: "No eligible row needs AI copy or an image" });
    }

    const hasAngle = Boolean(text(row.angle));
    const needsCopy = hasAngle || !text(row.ai_title) || !text(row.ai_description);
    const needsImage = parsePinImageUrls(row.image).length === 0;
    const needsCover = hasAngle || !hostedCoverUrl(row.image);
    const needsBoard = isLegacyOrMissingBoard(row.board);
    if (!needsCopy && !needsImage && !needsCover && !needsBoard) {
      return json({
        ok: true,
        generated: false,
        message: "This row already has AI copy and a valid image URL",
        row,
        ai_title: row.ai_title,
        ai_description: row.ai_description,
        image: row.image,
        copy_provider: "existing",
        image_provider: "existing",
      });
    }

    const mockCopy = process.env.PINQUEUE_MOCK_COPY === "true";
    const mockImage = process.env.PINQUEUE_MOCK_IMAGE === "true";
    const geminiKeys = parseKeys(process.env.GEMINI_API_KEY);
    const nvidiaKeys = parseKeys(process.env.NVIDIA_API_KEY);
    const openRouterKeys = parseKeys(process.env.OPENROUTER_API_KEY);
    if (needsCopy && !mockCopy && !geminiKeys.length && !openRouterKeys.length && !nvidiaKeys.length) {
      return json({ error: "Set GEMINI_API_KEY, OPENROUTER_API_KEY, or optionally NVIDIA_API_KEY to generate AI copy" }, 500);
    }

    const requestApi = async (
      url,
      options,
      reserveMs = FALLBACK_RESERVE_MS,
      maxTimeoutMs = REQUEST_TIMEOUT_MS
    ) => {
      const step = maxTimeoutMs === LLM_TIMEOUT_MS ? "llm_copy" : "image_gen";
      const timeoutMs = Math.min(
        REQUEST_TIMEOUT_MS,
        maxTimeoutMs,
        remainingTimeoutMs(startedAt, deadlineMs, step) - reserveMs
      );
      if (timeoutMs <= 0) {
        throw new Error(`${step}: generation time reserved for source-image fallback and Sheet update`);
      }
      if (maxTimeoutMs === LLM_TIMEOUT_MS) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetch(url, {
            ...options,
            signal: controller.signal,
          });
          const responseBody = await response.arrayBuffer();
          return new Response(responseBody, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        } catch (error) {
          if (controller.signal.aborted) {
            throw new Error(`${step}: LLM request timed out after ${timeoutMs} ms`);
          }
          const service = serviceNameForUrl(url);
          const wrappedError = new Error(
            `${service || "Upstream service"} request failed: ${safeErrorMessage(error)}`
          );
          if (service) wrappedError.service = service;
          throw addTimeoutStep(step, wrappedError);
        } finally {
          clearTimeout(timeout);
        }
      }
      try {
        return await fetch(url, {
          ...options,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const service = serviceNameForUrl(url);
        const wrappedError = new Error(
          `${service || "Upstream service"} request failed: ${safeErrorMessage(error)}`
        );
        if (service) wrappedError.service = service;
        throw addTimeoutStep(step, wrappedError);
      }
    };

    const hasCopyProvider = Boolean(nvidiaKeys.length || openRouterKeys.length || geminiKeys.length);
    const needsModel = hasCopyProvider && !mockCopy && (
      needsCopy || needsBoard || ((needsImage || needsCover) && !mockImage)
    );
    const requestCopyApi = (url, requestOptions) =>
      requestApi(
        url,
        requestOptions,
        options.skipFallbackReserve === true ? 0 : FALLBACK_RESERVE_MS,
        LLM_TIMEOUT_MS
      );
    const generatedCopy = needsModel
      ? await generateCopyAndPrompt(row, requestCopyApi)
      : {
        hook_text: fallbackHookText(row.product),
        cover_prompt: `${imagePrompt(row)} Center bold, legible white typography displaying exactly "${fallbackHookText(row.product)}".`,
        board: selectBoard(null, row),
        provider: mockCopy ? "mock" : "existing",
      };
    const product = text(row.product) || "Product";
    const aiTitle = hasAngle || !text(row.ai_title)
      ? mockCopy
        ? normalizeTitle(`${product} for Indian Bedroom Decor`, product)
        : generatedCopy.ai_title
      : row.ai_title;
    const aiDescription = hasAngle || !text(row.ai_description)
      ? mockCopy
        ? normalizeDescription(`Upgrade your Indian bedroom or desk with this ${product} available on Amazon India.`, product)
        : generatedCopy.ai_description
      : row.ai_description;
    let imageUrl = text(row.image);
    let imageProvider = null;
    let coverGenerated = false;
    let coverUrl = null;
    let coverSkippedReason = null;
    let imageFallbackReasons = [];
    if (needsImage && mockImage) {
      imageUrl = `[https://picsum.photos/seed/generated-$](https://picsum.photos/seed/generated-$){encodeURIComponent(row.id)}/600/900`;
      imageProvider = "mock";
    } else if (needsCover && !mockImage) {
      const result = await generateHostedImages(row, generatedCopy, requestApi);
      imageUrl = result.image;
      imageProvider = result.image_provider;
      coverGenerated = result.cover_generated;
      coverUrl = result.cover_url;
      coverSkippedReason = result.cover_skipped_reason;
      imageFallbackReasons = result.image_fallback_reasons;
    }
    const updated = {
      ...row,
      ai_title: aiTitle,
      ai_description: aiDescription,
      image: imageUrl,
      board: needsBoard ? generatedCopy.board || selectBoard(null, row) : row.board,
    };

    if (options.persist !== false) {
      try {
        await updateRow(
          {
            id: row.id,
            ai_title: updated.ai_title,
            ai_description: updated.ai_description,
            image: updated.image,
            board: updated.board,
          },
          { timeoutMs: remainingTimeoutMs(startedAt, deadlineMs, "sheets_write") }
        );
      } catch (error) {
        throw addTimeoutStep("sheets_write", error);
      }
    }

    return json({
      ok: true,
      generated: true,
      persisted: options.persist !== false,
      mock: (needsCopy && mockCopy) || (needsImage && mockImage),
      id: row.id,
      ai_title: updated.ai_title,
      ai_description: updated.ai_description,
      image: updated.image,
      board: updated.board,
      copy_provider: needsCopy
        ? (generatedCopy ? generatedCopy.provider : mockCopy ? "mock" : null)
        : "existing",
      image_provider: imageProvider || (needsImage && mockImage ? "mock" : "existing"),
      hook_text: generatedCopy && generatedCopy.hook_text || null,
      cover_prompt: generatedCopy && generatedCopy.cover_prompt || null,
      cover_generated: coverGenerated,
      cover_url: coverUrl,
      cover_skipped_reason: coverSkippedReason,
      image_fallback_reasons: imageFallbackReasons,
      row: updated,
    });
  } catch (error) {
    const message = safeErrorMessage(error);
    const service = serviceNameForError(error, message);
    console.error("[generate-pin]", message);
    const statusCode = message === "Invalid JSON request body"
      ? 400
      : /timeout|timed out|aborted|deadline elapsed|\b504\b/i.test(message)
        ? 504
        : 500;
    return json({
      error: service && !message.toLowerCase().includes(service.toLowerCase())
        ? `${service}: ${message}`
        : message,
      ...(service ? { service } : {}),
    }, statusCode);
  }
};