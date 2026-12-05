import { getRows, redactSecrets, updateRow } from "../lib/sheet.mjs";

const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";
const NVIDIA_API = "https://integrate.api.nvidia.com/v1/chat/completions";
const HF_IMAGE_API =
  "https://router.huggingface.co/hf-inference/models/stabilityai/stable-diffusion-3-medium-diffusers";
const IMGBB_API = "https://api.imgbb.com/1/upload";
const REQUEST_TIMEOUT_MS = 12000;
const FUNCTION_DEADLINE_MS = 25000;
const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
const DESCRIPTION_DISCLOSURE = "#ad As an Amazon Associate I earn from qualifying purchases";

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

function missingContent(row) {
  return !text(row.ai_title) || !text(row.ai_description) || !validHttpUrl(text(row.image));
}

function remainingTimeoutMs(startedAt) {
  const remaining = FUNCTION_DEADLINE_MS - (Date.now() - startedAt);
  if (remaining <= 0) throw new Error("Generation timed out before the request could start");
  return remaining;
}

function normalizeDescription(value, product) {
  const source = text(value).replace(
    new RegExp("\\s*" + DESCRIPTION_DISCLOSURE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", "i"),
    ""
  ).trim() || `Discover ${product}.`;
  const separator = source ? " " : "";
  const available = 400 - DESCRIPTION_DISCLOSURE.length - separator.length;
  return `${source.slice(0, available).trimEnd()}${separator}${DESCRIPTION_DISCLOSURE}`;
}

function imagePrompt(row) {
  return [
    "Create a polished, photorealistic Pinterest lifestyle product photograph.",
    "Vertical portrait composition with a 2:3 aspect ratio, suitable as an elegant product pin.",
    `Feature this product: ${text(row.product)}.`,
    `Style the scene for the Pinterest board "${text(row.board) || "Home Decor"}".`,
    "Use natural light, refined neutral colors, a clean uncluttered scene, and realistic materials.",
    "No text, lettering, logos, watermarks, borders, or collage panels.",
  ].join(" ");
}

function parseJsonText(value, provider) {
  const cleaned = text(value).replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new Error(`${provider} did not return valid JSON`);
  }
}

function validateGeneratedCopy(value, row, provider) {
  const aiTitle = text(value && value.ai_title);
  const aiDescription = text(value && value.ai_description);
  const generatedImagePrompt = text(value && value.image_prompt);
  if (!aiTitle || !aiDescription || !generatedImagePrompt) {
    throw new Error(`${provider} response must include ai_title, ai_description, and image_prompt`);
  }
  return {
    ai_title: aiTitle.slice(0, 100),
    ai_description: normalizeDescription(aiDescription, text(row.product)),
    image_prompt: generatedImagePrompt.slice(0, 1200),
  };
}

function copyPrompt(row) {
  return [
    "Create Pinterest affiliate-pin content for the product below.",
    `Product: ${text(row.product)}`,
    `Pinterest board: ${text(row.board) || "General"}`,
    'Return only a strict JSON object with string fields "ai_title", "ai_description", and "image_prompt".',
    '"ai_title" must be a catchy Pinterest title of at most 100 characters.',
    `"ai_description" must be at most 400 characters and end exactly with "${DESCRIPTION_DISCLOSURE}".`,
    '"image_prompt" must concisely describe an aesthetic product lifestyle scene in a vertical 2:3 composition. No text, logos, or watermark.',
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
    const detail = text(data && (data.error && (data.error.message || data.error) || data.message));
    throw new Error(`${provider} request failed (${response.status})${detail ? `: ${detail.slice(0, 240)}` : ""}`);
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
      max_tokens: 700,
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
  const nvidiaKeys = parseKeys(process.env.NVIDIA_API_KEY);
  if (nvidiaKeys.length) {
    try {
      return await tryKeys(nvidiaKeys, "NVIDIA NIM", (key) => generateWithNvidia(row, requestApi, key));
    } catch (error) {
      failures.push(`NVIDIA NIM: ${safeErrorMessage(error)}`);
    }
  }
  const openRouterKeys = parseKeys(process.env.OPENROUTER_API_KEY);
  if (openRouterKeys.length) {
    try {
      return await tryKeys(
        openRouterKeys,
        "OpenRouter",
        (key) => generateWithOpenRouter(row, requestApi, key)
      );
    } catch (error) {
      failures.push(`OpenRouter: ${safeErrorMessage(error)}`);
    }
  }
  const geminiKeys = parseKeys(process.env.GEMINI_API_KEY);
  if (geminiKeys.length) {
    try {
      return await tryKeys(geminiKeys, "Gemini", (key) => generateWithGemini(row, requestApi, key));
    } catch (error) {
      failures.push(`Gemini: ${safeErrorMessage(error)}`);
    }
  }
  if (!nvidiaKeys.length && !openRouterKeys.length && !geminiKeys.length) {
    throw new Error("Set NVIDIA_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY to generate AI copy and an image prompt");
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

async function fetchReferenceImage(sourceImage, requestApi) {
  if (!validHttpUrl(sourceImage)) return null;
  const response = await requestApi(sourceImage, { method: "GET", redirect: "follow" });
  if (!response.ok) throw new Error(`Source image request failed (HTTP ${response.status})`);
  const contentType = text(response.headers.get("content-type")).split(";")[0].toLowerCase();
  if (!contentType.startsWith("image/")) throw new Error("Source image URL did not return an image");
  const bytes = await readLimitedBody(response, MAX_SOURCE_IMAGE_BYTES, "Source");
  if (!bytes.length) throw new Error("Source image was empty");
  return { bytes, mimeType: contentType };
}

async function generateGeminiReferenceImage(row, generatedCopy, reference, requestApi, key) {
  const response = await requestApi(
    `${GEMINI_API}/models/gemini-2.5-flash-image:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: `${generatedCopy.image_prompt}\nKeep the exact product from the supplied reference image recognizable and accurate.` },
            {
              inline_data: {
                mime_type: reference.mimeType,
                data: reference.bytes.toString("base64"),
              },
            },
          ],
        }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          imageConfig: { aspectRatio: "2:3" },
        },
      }),
    }
  );
  const data = await responseJson(response, "Gemini reference image generation");
  const parts = (data.candidates || [])
    .flatMap((candidate) => candidate.content && candidate.content.parts || []);
  const imagePart = parts.find((part) => part.inlineData || part.inline_data);
  const inlineData = imagePart && (imagePart.inlineData || imagePart.inline_data);
  if (!inlineData || !inlineData.data) throw new Error("Gemini did not return image data");
  return {
    bytes: Buffer.from(inlineData.data, "base64"),
    mimeType: inlineData.mimeType || inlineData.mime_type || "image/png",
  };
}

async function generateHuggingFaceImage(generatedCopy, requestApi) {
  if (!process.env.HF_API_TOKEN) throw new Error("HF_API_TOKEN is not set");
  const response = await requestApi(HF_IMAGE_API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.HF_API_TOKEN}`,
      "Content-Type": "application/json",
      Accept: "image/*",
    },
    body: JSON.stringify({
      inputs: generatedCopy.image_prompt,
      parameters: { width: 1024, height: 1536 },
    }),
  });
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, " ").slice(0, 240);
    throw new Error(`Hugging Face image generation failed (${response.status})${detail ? `: ${detail}` : ""}`);
  }
  const contentType = text(response.headers.get("content-type")).split(";")[0].toLowerCase();
  if (!contentType.startsWith("image/")) {
    const detail = (await response.text()).replace(/\s+/g, " ").slice(0, 240);
    throw new Error(`Hugging Face returned a non-image response${detail ? `: ${detail}` : ""}`);
  }
  const bytes = await readLimitedBody(response, MAX_SOURCE_IMAGE_BYTES, "Hugging Face");
  if (!bytes.length) throw new Error("Hugging Face returned an empty image");
  return { bytes, mimeType: contentType };
}

async function generateImage(row, generatedCopy, requestApi) {
  const failures = [];
  const geminiKeys = parseKeys(process.env.GEMINI_API_KEY);
  if (text(row.source_image) && validHttpUrl(text(row.source_image)) && geminiKeys.length) {
    try {
      const reference = await fetchReferenceImage(text(row.source_image), requestApi);
      if (reference) {
        return await tryKeys(
          geminiKeys,
          "Gemini reference image generation",
          (key) => generateGeminiReferenceImage(row, generatedCopy, reference, requestApi, key)
        );
      }
    } catch (error) {
      failures.push(`Gemini reference image: ${safeErrorMessage(error)}`);
    }
  } else if (text(row.source_image) && !validHttpUrl(text(row.source_image))) {
    failures.push("Source image URL is not a valid HTTP(S) URL");
  }

  if (process.env.HF_API_TOKEN) {
    try {
      return await generateHuggingFaceImage(generatedCopy, requestApi);
    } catch (error) {
      failures.push(safeErrorMessage(error));
    }
  }
  if (!failures.length) {
    failures.push("Gemini reference generation requires GEMINI_API_KEY and a valid source_image");
  }
  if (!process.env.HF_API_TOKEN) failures.push("HF_API_TOKEN is not set for text-to-image fallback");
  throw new Error(`Image generation failed. ${failures.join("; ")}`);
}

async function hostImage(image, row, requestApi) {
  if (!process.env.IMGBB_API_KEY) {
    throw new Error("IMGBB_API_KEY is required to host the generated image");
  }
  const form = new FormData();
  form.set("key", process.env.IMGBB_API_KEY);
  form.set("image", image.bytes.toString("base64"));
  form.set("name", `pin-${text(row.id) || "generated"}`);
  const response = await requestApi(IMGBB_API, { method: "POST", body: form });
  const data = await responseJson(response, "ImgBB");
  const imageUrl = data.data && data.data.url;
  if (!validHttpUrl(imageUrl)) throw new Error("ImgBB did not return a public HTTP(S) image URL");
  return imageUrl;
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

export default async (req) => {
  const startedAt = Date.now();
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

    const rows = await getRows({ timeoutMs: remainingTimeoutMs(startedAt) });
    const row = body && body.id != null
      ? rows.find((item) => String(item.id) === String(body.id))
      : rows.find((item) => status(item) === "pending" && missingContent(item));
    if (!row) {
      if (body && body.id != null) return json({ error: `Row not found: ${body.id}` }, 404);
      return json({ ok: true, skipped: true, message: "No Pending row needs AI copy or an image" });
    }

    const needsCopy = !text(row.ai_title) || !text(row.ai_description);
    const needsImage =
      !validHttpUrl(text(row.image)) ||
      Boolean(body && validHttpUrl(text(row.source_image)));
    if (!needsCopy && !needsImage) {
      return json({
        ok: true,
        generated: false,
        message: "This row already has AI copy and a valid image URL",
        row,
        ai_title: row.ai_title,
        ai_description: row.ai_description,
        image: row.image,
      });
    }

    const mockCopy = process.env.PINQUEUE_MOCK_COPY === "true";
    const mockImage = process.env.PINQUEUE_MOCK_IMAGE === "true";
    if (needsImage && !mockImage && !process.env.IMGBB_API_KEY) {
      return json({ error: "IMGBB_API_KEY is required to host the generated image" }, 500);
    }
    const geminiKeys = parseKeys(process.env.GEMINI_API_KEY);
    if (needsImage && !mockImage && !process.env.HF_API_TOKEN && !geminiKeys.length) {
      return json({ error: "Set GEMINI_API_KEY or HF_API_TOKEN to generate a pin image" }, 500);
    }
    const nvidiaKeys = parseKeys(process.env.NVIDIA_API_KEY);
    const openRouterKeys = parseKeys(process.env.OPENROUTER_API_KEY);
    if (needsCopy && !mockCopy && !nvidiaKeys.length && !openRouterKeys.length && !geminiKeys.length) {
      return json({ error: "Set NVIDIA_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY to generate AI copy" }, 500);
    }

    const requestApi = (url, options) => {
      return fetch(url, {
        ...options,
        signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remainingTimeoutMs(startedAt))),
      });
    };

    const hasCopyProvider = Boolean(nvidiaKeys.length || openRouterKeys.length || geminiKeys.length);
    const needsModel = hasCopyProvider && ((needsCopy && !mockCopy) || (needsImage && !mockImage));
    const generatedCopy = needsModel ? await generateCopyAndPrompt(row, requestApi) : null;
    const product = text(row.product) || "Product";
    const aiTitle = text(row.ai_title) || (
      mockCopy
        ? `${product.slice(0, 82)} | Pinterest Pin`.slice(0, 100)
        : generatedCopy.ai_title
    );
    const aiDescription = text(row.ai_description) || (
      mockCopy
        ? normalizeDescription(`A locally generated preview for ${product}.`, product)
        : generatedCopy.ai_description
    );
    let imageUrl = text(row.image);
    if (needsImage && mockImage) {
      imageUrl = `https://picsum.photos/seed/generated-${encodeURIComponent(row.id)}/600/900`;
    } else if (needsImage) {
      const image = await generateImage(
        row,
        { image_prompt: generatedCopy ? generatedCopy.image_prompt : imagePrompt(row) },
        requestApi
      );
      imageUrl = await hostImage(image, row, requestApi);
    }
    const updated = {
      ...row,
      ai_title: aiTitle,
      ai_description: aiDescription,
      image: imageUrl,
    };

    await updateRow(
      {
        id: row.id,
        ai_title: updated.ai_title,
        ai_description: updated.ai_description,
        image: updated.image,
      },
      { timeoutMs: remainingTimeoutMs(startedAt) }
    );

    return json({
      ok: true,
      generated: true,
      mock: (needsCopy && mockCopy) || (needsImage && mockImage),
      id: row.id,
      ai_title: updated.ai_title,
      ai_description: updated.ai_description,
      image: updated.image,
      row: updated,
    });
  } catch (error) {
    const message = safeErrorMessage(error);
    console.error("[generate-pin]", message);
    const statusCode = message === "Invalid JSON request body" ? 400 : 500;
    return json({ error: message }, statusCode);
  }
};
