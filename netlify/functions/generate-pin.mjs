import sharp from "sharp";
import { getRows, redactSecrets, updateRow } from "../lib/sheet.mjs";

const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";
const NVIDIA_API = "https://integrate.api.nvidia.com/v1/chat/completions";
const IMGBB_API = "https://api.imgbb.com/1/upload";
const CLOUDFLARE_AI_API = "https://api.cloudflare.com/client/v4/accounts";
const CLOUDFLARE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const REQUEST_TIMEOUT_MS = 12000;
const LLM_TIMEOUT_MS = 6000;
const FUNCTION_DEADLINE_MS = 25000;
const FALLBACK_RESERVE_MS = 9000;
const SHEET_UPDATE_RESERVE_MS = 4000;
const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
const DESCRIPTION_DISCLOSURE = "#ad As an Amazon Associate I earn from qualifying purchases.";
const DESCRIPTION_CTA = "Tap to check price on Amazon.";
const ALLOWED_BOARDS = [
  "Aesthetic Bedroom Decor",
  "Budget Hostel Room Decor",
  "Desk Setup Finds",
  "Unique Gift Ideas",
  "Kitchen Finds",
  "Indian Home Decor",
];
const BANNED_COPY_PHRASES = [
  "cozy room vibes",
  "elevate your space",
  "transform your space",
  "budget room decor india",
  "must-have",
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
    return url.protocol === "https:" && url.hostname.toLowerCase() === "i.ibb.co"
      ? firstUrl
      : null;
  } catch {
    return null;
  }
}

function missingContent(row) {
  return Boolean(text(row.angle)) ||
    !text(row.ai_title) ||
    !text(row.ai_description) ||
    !parsePinImageUrls(row.image).length ||
    !text(row.board) ||
    text(row.board).toLowerCase() === "home decor";
}

function fallbackBoard(row) {
  const context = `${text(row.angle)} ${text(row.product)}`.toLowerCase();
  if (/\bgift\b|\bpresent\b/.test(context)) return "Unique Gift Ideas";
  if (/\bkitchen\b|\bcookware\b|\bcook\b|\bcoffee\b|\btea\b/.test(context)) return "Kitchen Finds";
  if (/\bdesk\b|\bworkspace\b|\bstudy\b|\bkeyboard\b|\bmonitor\b/.test(context)) return "Desk Setup Finds";
  if (/\bhostel\b|\bdorm\b|\bbudget\b|\bunder\s*₹?\d+/.test(context)) return "Budget Hostel Room Decor";
  if (/\bbedroom\b|\bbed\b|\bwall\b|\broom\b|\bdecor\b/.test(context)) return "Aesthetic Bedroom Decor";
  return "Indian Home Decor";
}

function selectBoard(value, row) {
  const existingBoard = text(row.board);
  if (existingBoard && existingBoard.toLowerCase() !== "home decor") return existingBoard;
  const requestedBoard = text(value && value.board).toLowerCase();
  return ALLOWED_BOARDS.find((board) => board.toLowerCase() === requestedBoard) || fallbackBoard(row);
}

function remainingTimeoutMs(startedAt, deadlineMs = FUNCTION_DEADLINE_MS) {
  const remaining = deadlineMs - (Date.now() - startedAt);
  if (remaining <= 0) throw new Error("Generation timed out before the request could start");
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
    /(?:amazon|price)\b/i.test(lastSentence);
  const callToAction = hasCallToAction
    ? sentences.pop().slice(0, 100).replace(/[.!?]*$/, ".")
    : DESCRIPTION_CTA;
  let body = sentences.slice(0, 2).join(" ").trim();
  if (!body) body = `This ${product} makes everyday use feel simple and thoughtfully considered.`;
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
    `Style it in a clean modern Indian bedroom, desk, or living corner suited to the "${text(row.board) || "Home Decor"}" board.`,
    "Show rich, realistic wood grain, linen, plaster, and matte ceramic textures with sharp focus on the styled product.",
    "Leave clean negative space in the bottom third for a separate typography overlay.",
    "No baked-in text, lettering, logos, watermarks, borders, or collage panels; avoid heavy bokeh over the subject, neon tropes, and plastic AI-glow lighting.",
  ].join(" ");
}

function containsBannedCopy(value) {
  const lowered = text(value).toLowerCase();
  return BANNED_COPY_PHRASES.some((phrase) => lowered.includes(phrase));
}

function normalizeTitle(value, product) {
  let title = text(value).replace(/\s*\|.*$/, "").replace(/\s+/g, " ").trim();
  if (!title || containsBannedCopy(title)) {
    title = `The ${product} Detail That Makes Your Space Feel Finished`;
  }
  if (title.length < 50) {
    title = `${title.replace(/[.!?]+$/, "")} — a room detail worth saving for a warmer, more finished space`;
  }
  if (title.length < 50) {
    title = `A thoughtful ${product} find for a warmer, more personal room refresh`;
  }
  return title.slice(0, 75).trimEnd();
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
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

function createCoverOverlaySvg(hookText) {
  const width = 1024;
  const height = 1536;
  const horizontalPadding = 104;
  const safeTextWidth = width - horizontalPadding * 2;
  const lines = splitHookLines(hookText);
  const longestLine = Math.max(...lines.map((line) => line.length));
  const fontSize = Math.max(64, Math.min(112, Math.floor(safeTextWidth / Math.max(1, longestLine * 0.68))));
  const headlineY = lines.length === 1 ? [1350] : [1265, 1390];
  const encodedLines = lines.map((line, index) => {
    const estimatedWidth = line.length * fontSize * 0.78;
    const fitAttributes = estimatedWidth > safeTextWidth
      ? ` textLength="${safeTextWidth}" lengthAdjust="spacingAndGlyphs"`
      : "";
    return `<text x="512" y="${headlineY[index]}" text-anchor="middle" fill="#fff" font-family="Arial, Helvetica, sans-serif" font-size="${fontSize}" font-weight="800" letter-spacing="1.5" filter="url(#headline-shadow)"${fitAttributes}>${escapeXml(line)}</text>`;
  }).join("\n");
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    "<defs>",
    '<linearGradient id="bottom-scrim" x1="0" y1="1000" x2="0" y2="1536" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.72"/></linearGradient>',
    '<filter id="headline-shadow" x="-10%" y="-15%" width="120%" height="130%"><feGaussianBlur in="SourceAlpha" stdDeviation="3"/><feOffset dy="3"/><feComponentTransfer><feFuncA type="linear" slope="0.35"/></feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>',
    "</defs>",
    '<rect x="0" y="1000" width="1024" height="536" fill="url(#bottom-scrim)"/>',
    '<text x="512" y="1150" text-anchor="middle" fill="#fff" font-family="Arial, Helvetica, sans-serif" font-size="18" font-weight="700" letter-spacing="2.5">SWIPE TO SEE PRODUCT</text>',
    encodedLines,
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
    hookWords.length >= 3 &&
    hookWords.length <= 5 &&
    /^[A-Z0-9 '-]+$/.test(suppliedHook) &&
    !containsBannedCopy(suppliedHook)
      ? suppliedHook
      : "INSTANT WALL UPGRADE";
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
    "Create engaging Pinterest affiliate-pin content tailored for Indian shoppers.",
    `Product: ${text(row.product)}`,
    `Creative angle: ${angle || "Choose the strongest product-use, room-upgrade, or gifting angle."}`,
    `Pinterest board: ${text(row.board) || "General"}`,
    `Choose exactly one best-matching board for this product from: ${ALLOWED_BOARDS.join(", ")}.`,
    'Return only a strict JSON object with string fields "ai_title", "ai_description", "hook_text", "cover_prompt", and "board".',
    '"ai_title" must be 50 to 75 characters, sound like a real Pinterest creator saving a great find, and focus on a visual transformation, thoughtful gift, or room upgrade. Do not keyword-stuff or use pipe separators.',
    `"ai_description" must be 2 to 3 natural, readable sentences focused on the product's use case. Include relevant SEO phrases such as Amazon India finds, hostel room decor, or desk setup naturally. End with a direct CTA such as "${DESCRIPTION_CTA}" followed by "${DESCRIPTION_DISCLOSURE}".`,
    "Use no more than one optional, relevant hashtag in the description; never stuff hashtags.",
    '"hook_text" must be a punchy, specific, curiosity-driven uppercase headline of 3 to 5 words.',
    '"ai_title" and "hook_text" must not use these clichés or filler phrases: "Cozy Room Vibes", "Elevate Your Space", "Transform Your Space", "Budget Room Decor India", or "Must-Have".',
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
    throw new Error(`${provider} request failed (${response.status})${detail ? `: ${detail}` : ""}`);
  }
  if (!data) throw new Error(`${provider} returned invalid JSON`);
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
  const response = await requestApi("https://openrouter.ai/api/v1/chat/completions", {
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
        generationConfig: { responseMimeType: "application/json" },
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
      failures.push(`Gemini: ${safeErrorMessage(error)}`);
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
      failures.push(`OpenRouter: ${safeErrorMessage(error)}`);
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
      failures.push(`NVIDIA NIM: ${safeErrorMessage(error)}`);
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
  if (!process.env.IMGBB_API_KEY) {
    throw new Error("IMGBB_API_KEY is required to host the generated image");
  }
  const form = new FormData();
  form.set("key", process.env.IMGBB_API_KEY);
  form.set("image", image.bytes.toString("base64"));
  const extension = image.mimeType === "image/jpeg"
    ? ".jpg"
    : image.mimeType === "image/png"
      ? ".png"
      : "";
  form.set("name", `pin-${text(row.id) || "generated"}${extension}`);
  const response = await requestApi(IMGBB_API, { method: "POST", body: form }, reserveMs);
  const data = await responseJson(response, "ImgBB");
  const imageUrl = data.data && data.data.url;
  if (!validHttpUrl(imageUrl)) throw new Error("ImgBB did not return a public HTTP(S) image URL");
  if (image.mimeType === "image/jpeg" && !new URL(imageUrl).pathname.toLowerCase().endsWith(".jpg")) {
    throw new Error("ImgBB did not return a .jpg URL for the generated JPEG image");
  }
  return imageUrl;
}

async function generateCloudflareCover(generatedCopy, requestApi) {
  const accountId = text(process.env.CLOUDFLARE_ACCOUNT_ID);
  const apiToken = text(process.env.CLOUDFLARE_API_TOKEN);
  if (String(process.env.ENABLE_CLOUDFLARE_COVER || "true").toLowerCase() !== "true") {
    return { image: null, skippedReason: "Cloudflare cover generation is disabled" };
  }
  if (!accountId || !apiToken) {
    return { image: null, skippedReason: "Cloudflare credentials are not configured" };
  }
  try {
    const response = await requestApi(
      `${CLOUDFLARE_AI_API}/${encodeURIComponent(accountId)}/ai/run/${CLOUDFLARE_MODEL}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: generatedCopy.cover_prompt, steps: 4 }),
      },
      SHEET_UPDATE_RESERVE_MS
    );
    const data = await responseJson(response, "Cloudflare Workers AI");
    const imageBase64 = data.result && data.result.image;
    if (typeof imageBase64 !== "string" || !imageBase64.trim()) {
      throw new Error("Cloudflare Workers AI returned no image data");
    }
    return {
      image: { bytes: Buffer.from(imageBase64, "base64"), mimeType: "image/jpeg" },
      skippedReason: null,
    };
  } catch (error) {
    return { image: null, skippedReason: safeErrorMessage(error) };
  }
}

async function uploadProductImage(sourceUrl, row, index, requestApi) {
  try {
    const image = await fetchReferenceImage(sourceUrl, requestApi, SHEET_UPDATE_RESERVE_MS);
    return {
      url: await hostImage(image, { ...row, id: `${text(row.id) || "pin"}-product-${index + 1}` }, requestApi, SHEET_UPDATE_RESERVE_MS),
      provider: "Amazon image via ImgBB",
      fallbackReason: null,
    };
  } catch (error) {
    return {
      url: sourceUrl,
      provider: "Amazon source image URL",
      fallbackReason: safeErrorMessage(error),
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
  const coverPromise = (async () => {
    const cover = await generateCloudflareCover(generatedCopy, requestApi);
    if (!cover.image) return { coverUrl: "", skippedReason: cover.skippedReason };
    try {
      const composedCover = {
        bytes: await sharp(cover.image.bytes)
          .resize(1024, 1536, { fit: "cover", position: "centre" })
          .composite([{
            input: Buffer.from(createCoverOverlaySvg(generatedCopy.hook_text)),
            top: 0,
            left: 0,
          }])
          .jpeg({ quality: 90 })
          .toBuffer(),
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
      return { coverUrl: "", skippedReason: `ImgBB cover upload failed: ${safeErrorMessage(error)}` };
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
      coverUrl ? "Cloudflare Workers AI + ImgBB cover" : "",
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
    if (parsedRequest.provided && !process.env.ADMIN_PASSWORD) {
      return json({ error: "ADMIN_PASSWORD is not set" }, 500);
    }
    if (
      parsedRequest.provided &&
      (!body || typeof body !== "object" || Array.isArray(body) || body.token !== process.env.ADMIN_PASSWORD)
    ) {
      return json({ error: "Unauthorized" }, 401);
    }

    const rows = await getRows({ timeoutMs: remainingTimeoutMs(startedAt, deadlineMs) });
    const row = body && body.id != null
      ? rows.find((item) => String(item.id) === String(body.id))
      : rows.find((item) => status(item) === "pending" && missingContent(item));
    if (!row) {
      if (body && body.id != null) return json({ error: `Row not found: ${body.id}` }, 404);
      return json({ ok: true, skipped: true, message: "No Pending row needs AI copy or an image" });
    }

    const hasAngle = Boolean(text(row.angle));
    const needsCopy = hasAngle || !text(row.ai_title) || !text(row.ai_description);
    const needsImage = parsePinImageUrls(row.image).length === 0;
    const needsCover = hasAngle || !hostedCoverUrl(row.image);
    const needsBoard = !text(row.board) || text(row.board).toLowerCase() === "home decor";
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
      const timeoutMs = Math.min(
        REQUEST_TIMEOUT_MS,
        maxTimeoutMs,
        remainingTimeoutMs(startedAt, deadlineMs) - reserveMs
      );
      if (timeoutMs <= 0) {
        throw new Error("Generation time reserved for source-image fallback and Sheet update");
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
            throw new Error(`LLM request timed out after ${timeoutMs} ms`);
          }
          throw error;
        } finally {
          clearTimeout(timeout);
        }
      }
      return fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
      });
    };

    const hasCopyProvider = Boolean(nvidiaKeys.length || openRouterKeys.length || geminiKeys.length);
    const needsModel = hasCopyProvider && !mockCopy && (
      needsCopy || needsBoard || ((needsImage || needsCover) && !mockImage)
    );
    const requestCopyApi = (url, options) =>
      requestApi(url, options, FALLBACK_RESERVE_MS, LLM_TIMEOUT_MS);
    const generatedCopy = needsModel
      ? await generateCopyAndPrompt(row, requestCopyApi)
      : {
        hook_text: "AMAZON INDIA FINDS",
        cover_prompt: `${imagePrompt(row)} Center bold, legible white typography displaying exactly "AMAZON INDIA FINDS".`,
        board: selectBoard(null, row),
        provider: mockCopy ? "mock" : "existing",
      };
    const product = text(row.product) || "Product";
    const aiTitle = hasAngle || !text(row.ai_title)
      ? mockCopy
        ? normalizeTitle(`${product} makes a thoughtful room upgrade`, product)
        : generatedCopy.ai_title
      : row.ai_title;
    const aiDescription = hasAngle || !text(row.ai_description)
      ? mockCopy
        ? normalizeDescription(`This ${product} makes everyday use feel simple and thoughtfully considered.`, product)
        : generatedCopy.ai_description
      : row.ai_description;
    let imageUrl = text(row.image);
    let imageProvider = null;
    let coverGenerated = false;
    let coverUrl = null;
    let coverSkippedReason = null;
    let imageFallbackReasons = [];
    if (needsImage && mockImage) {
      imageUrl = `https://picsum.photos/seed/generated-${encodeURIComponent(row.id)}/600/900`;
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
      await updateRow(
        {
          id: row.id,
          ai_title: updated.ai_title,
          ai_description: updated.ai_description,
          image: updated.image,
          board: updated.board,
        },
        { timeoutMs: remainingTimeoutMs(startedAt, deadlineMs) }
      );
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
    console.error("[generate-pin]", message);
    const statusCode = message === "Invalid JSON request body" ? 400 : 500;
    return json({ error: message }, statusCode);
  }
};
