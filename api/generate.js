import { verifySupabaseAuth } from "./_auth.js";

export const config = {
  maxDuration: 60
};

const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const DEFAULT_PROVIDER_ORDER = "gemini,openrouter,freellm";

// Hardcoded fallback lists (used if live model discovery fails)
const DEFAULT_GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.0-flash"
];

const DEFAULT_OPENROUTER_MODELS = [
  "google/gemma-3-27b-it:free",
  "google/gemma-3-12b-it:free",
  "meta-llama/llama-3.2-11b-vision-instruct:free",
  "qwen/qwen2.5-vl-32b-instruct:free"
];

const DEFAULT_FREELLM_MODELS = [
  "gpt-4o-mini"
];

// In-memory cache for auto-discovered free models (persists across warm serverless invocations)
const MODEL_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const openRouterCache = {
  text: { timestamp: 0, models: [] },
  vision: { timestamp: 0, models: [] }
};
let geminiCache = { timestamp: 0, models: [] };

const outputSchema = {
  type: "object",
  properties: {
    area: {
      type: "string",
      description: "Neighborhood, locality, or area name where the business is located. Empty string if not found."
    },
    listingName: {
      type: "string",
      description: "Official business or listing name as shown in the files/text. Empty string if not found."
    },
    businessSince: {
      type: "string",
      description: "Year or date the business started (e.g., 2018 or Since 2015). Empty string if not found."
    },
    address: {
      type: "string",
      description: "Full street address including shop/floor/road/city if available. Empty string if not found."
    },
    categories: {
      type: "array",
      description: "3 to 5 concise, recommended business categories supported by the supplied evidence.",
      items: { type: "string" }
    },
    phoneNumber: {
      type: "string",
      description: "Phone/mobile number(s) explicitly found in the files/text. Empty string if not found."
    },
    services: {
      type: "array",
      description: "Up to 7 concise, specific services offered by the business.",
      items: { type: "string" }
    },
    facilities: {
      type: "array",
      description: "Up to 7 concise facilities or amenities explicitly mentioned or clearly visible (e.g., AC, Wi-Fi, Parking, Home Delivery).",
      items: { type: "string" }
    },
    paymentMethods: {
      type: "string",
      description: "Accepted payment methods (e.g., Cash, bKash, Nagad, Card) explicitly supported. Empty string if not found."
    },
    openingHours: {
      type: "string",
      description: "Opening and closing days/times explicitly supported. Empty string if not found."
    }
  },
  required: [
    "area",
    "listingName",
    "businessSince",
    "address",
    "categories",
    "phoneNumber",
    "services",
    "facilities",
    "paymentMethods",
    "openingHours"
  ],
  additionalProperties: false
};

const SYSTEM_INSTRUCTION = [
  "You are a careful business listing information extraction assistant.",
  "Analyze ALL supplied pictures, documents, extracted document text, and user instructions together.",
  "Extract ONLY facts supported by the supplied inputs. Never invent a phone number, address, year, service, facility, payment method, or opening hours.",
  "If a value is not visible or stated anywhere, return an empty string (or empty array for list fields).",
  "For categories, provide 3 to 5 concise recommended categories that accurately match the business evidence.",
  "For services and facilities, provide up to 7 concise, non-duplicate items each.",
  "Understand English, Bangla, and Banglish instructions cleanly.",
  "Return strictly valid JSON matching the required schema."
].join(" ");

const MAX_PARTS = 200;
const PROCESS_CONCURRENCY = 6;
const CLOUD_FETCH_TIMEOUT_MS = 15000;
const DISCOVERY_TIMEOUT_MS = 6000;
const PER_ATTEMPT_TIMEOUT_MS = 18000;
const TOTAL_BUDGET_MS = 54000;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const ALLOWED_BLOB_SUFFIX = ".public.blob.vercel-storage.com";
const CLOUDINARY_HOST = "res.cloudinary.com";

function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function parseList(envValue, fallbackList) {
  const raw = cleanString(envValue);
  if (!raw || raw.toLowerCase() === "auto") return fallbackList;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : fallbackList;
}

function dedupeStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = cleanString(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function cleanArray(value, limit) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const text = cleanString(item);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => runWorker()
  );
  await Promise.all(workers);
  return results;
}

function extractMessageText(messageContent) {
  if (typeof messageContent === "string") {
    return messageContent;
  }
  if (Array.isArray(messageContent)) {
    return messageContent
      .map((item) => (typeof item?.text === "string" ? item.text : ""))
      .join("\n");
  }
  return "";
}

function parseJsonResponse(rawText) {
  const trimmed = String(rawText || "").trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(unfenced.slice(start, end + 1));
    }
    throw new Error("Provider returned malformed JSON.");
  }
}

function normalizeOutput(parsed) {
  return {
    area: cleanString(parsed.area),
    listingName: cleanString(parsed.listingName),
    businessSince: cleanString(parsed.businessSince),
    address: cleanString(parsed.address),
    categories: cleanArray(parsed.categories, 5),
    phoneNumber: cleanString(parsed.phoneNumber),
    services: cleanArray(parsed.services, 7),
    facilities: cleanArray(parsed.facilities, 7),
    paymentMethods: cleanString(parsed.paymentMethods),
    openingHours: cleanString(parsed.openingHours)
  };
}

function isAllowedBlobUrl(url) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.hostname.endsWith(ALLOWED_BLOB_SUFFIX)
  );
}

function isAllowedCloudinaryImageUrl(url) {
  if (url.protocol !== "https:" || url.username || url.password || url.hostname !== CLOUDINARY_HOST) {
    return false;
  }
  const configuredCloud = cleanString(process.env.CLOUDINARY_CLOUD_NAME);
  if (configuredCloud) {
    return url.pathname.startsWith(`/${configuredCloud}/image/upload/`);
  }
  return /^\/[a-zA-Z0-9_-]+\/image\/upload\//.test(url.pathname);
}

async function fetchWithTimeout(url, options, timeoutMs, timeoutLabel) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError") {
      const err = new Error(`${timeoutLabel} timed out.`);
      err.retryable = true;
      throw err;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function readRequestBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    return req.body.trim() ? JSON.parse(req.body) : {};
  }
  if (typeof req.body === "object") {
    return req.body;
  }
  return {};
}

// Auto-discover free vision-capable models from OpenRouter API
async function discoverOpenRouterFreeModels(hasImageInput) {
  const cacheKey = hasImageInput ? "vision" : "text";
  const cacheEntry = openRouterCache[cacheKey];
  const now = Date.now();
  if (cacheEntry.models.length && (now - cacheEntry.timestamp < MODEL_CACHE_TTL_MS)) {
    return cacheEntry.models;
  }
  try {
    const res = await fetchWithTimeout(
      OPENROUTER_MODELS_URL,
      { method: "GET" },
      DISCOVERY_TIMEOUT_MS,
      "OpenRouter model discovery"
    );
    if (!res.ok) return DEFAULT_OPENROUTER_MODELS;
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    const freeModels = list
      .filter((m) => {
        const id = String(m?.id || "");
        const promptPrice = Number(m?.pricing?.prompt ?? 1);
        const completionPrice = Number(m?.pricing?.completion ?? 1);
        const isFree = id.endsWith(":free") || (promptPrice === 0 && completionPrice === 0);
        if (!isFree) return false;
        if (hasImageInput) {
          const inputMods = m?.architecture?.input_modalities || [];
          const modality = String(m?.architecture?.modality || "").toLowerCase();
          return inputMods.includes("image") || modality.includes("image") || /vision|vl|gemma-3|gemini/i.test(id);
        }
        return true;
      })
      .map((m) => m.id);

    if (freeModels.length) {
      // Keep preferred defaults at the front, followed by newly discovered free models
      const merged = dedupeStrings([...DEFAULT_OPENROUTER_MODELS, ...freeModels]).slice(0, 12);
      openRouterCache[cacheKey] = { timestamp: now, models: merged };
      return merged;
    }
  } catch (err) {
    console.warn("OpenRouter auto-discovery failed, using defaults:", err.message);
  }
  return DEFAULT_OPENROUTER_MODELS;
}

// Auto-discover Gemini flash/vision models available for this API key
async function discoverGeminiFreeModels(apiKey) {
  const now = Date.now();
  if (geminiCache.models.length && (now - geminiCache.timestamp < MODEL_CACHE_TTL_MS)) {
    return geminiCache.models;
  }
  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchWithTimeout(
      endpoint,
      { method: "GET" },
      DISCOVERY_TIMEOUT_MS,
      "Gemini model discovery"
    );
    if (!res.ok) return DEFAULT_GEMINI_MODELS;
    const json = await res.json();
    const list = Array.isArray(json?.models) ? json.models : [];
    const flashModels = list
      .filter((m) => {
        const methods = m?.supportedGenerationMethods || [];
        const name = String(m?.name || "");
        return methods.includes("generateContent") && /gemini.*flash/i.test(name) && !/embedding|thinking|tts|image-gen/i.test(name);
      })
      .map((m) => m.name.replace(/^models\//, ""));

    if (flashModels.length) {
      const merged = dedupeStrings([...DEFAULT_GEMINI_MODELS, ...flashModels]).slice(0, 6);
      geminiCache = { timestamp: now, models: merged };
      return merged;
    }
  } catch (err) {
    console.warn("Gemini auto-discovery failed, using defaults:", err.message);
  }
  return DEFAULT_GEMINI_MODELS;
}

async function processCloudFile(fileUrl, mimeType, fileName) {
  let url;
  try {
    url = new URL(fileUrl);
  } catch {
    throw new Error("Invalid cloud file URL.");
  }

  const normalizedMime = (mimeType || "application/octet-stream")
    .split(";")[0]
    .trim()
    .toLowerCase();

  const isBlob = isAllowedBlobUrl(url);
  const isCloudinaryImage = isAllowedCloudinaryImageUrl(url);

  if (!isBlob && !(isCloudinaryImage && normalizedMime.startsWith("image/"))) {
    throw new Error("Invalid cloud file URL.");
  }

  if (normalizedMime.startsWith("image/")) {
    return {
      kind: "image_url",
      mimeType: normalizedMime,
      url: url.toString(),
      fileName: fileName || "image"
    };
  }

  const source = await fetchWithTimeout(url, {}, CLOUD_FETCH_TIMEOUT_MS, "Cloud file download");
  if (!source.ok) {
    throw new Error(`Cloud file download failed (${source.status}).`);
  }

  const contentLength = Number(source.headers.get("content-length") || 0);
  if (contentLength > MAX_PDF_BYTES) {
    throw new Error(`File "${fileName || "document"}" is too large (max 25 MB).`);
  }

  const headerMime = (source.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const resolvedMime =
    normalizedMime && normalizedMime !== "application/octet-stream"
      ? normalizedMime
      : (headerMime || "application/octet-stream");

  if (resolvedMime === "text/plain") {
    const text = await source.text();
    if (!text.trim()) return null;
    const label = fileName ? `\nDOCUMENT: ${fileName}\n` : "\nDOCUMENT TEXT:\n";
    return { kind: "text", text: label + text };
  }

  const bytes = Buffer.from(await source.arrayBuffer());
  if (!bytes.length) {
    throw new Error("Uploaded file is empty.");
  }
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error(`File "${fileName || "document"}" is too large (max 25 MB).`);
  }

  return {
    kind: "file_base64",
    mimeType: resolvedMime,
    base64: bytes.toString("base64"),
    fileName: fileName || "document.pdf"
  };
}

async function ensureImageBase64(part) {
  if (part.base64) return part.base64;
  const res = await fetchWithTimeout(part.url, {}, CLOUD_FETCH_TIMEOUT_MS, "Image fetch for Gemini");
  if (!res.ok) {
    throw new Error(`Image fetch failed (${res.status}).`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return bytes.toString("base64");
}

function toOpenAIParts(normalizedParts) {
  return normalizedParts.map((part) => {
    if (part.kind === "text") {
      return { type: "text", text: part.text };
    }
    if (part.kind === "image_url") {
      return { type: "image_url", image_url: { url: part.url } };
    }
    if (part.kind === "image_base64") {
      return {
        type: "image_url",
        image_url: { url: `data:${part.mimeType};base64,${part.base64}` }
      };
    }
    return {
      type: "file",
      file: {
        filename: part.fileName,
        file_data: `data:${part.mimeType};base64,${part.base64}`
      }
    };
  });
}

async function toGeminiParts(normalizedParts) {
  const out = [];
  for (const part of normalizedParts) {
    if (part.kind === "text") {
      out.push({ text: part.text });
    } else if (part.kind === "image_url") {
      const base64 = await ensureImageBase64(part);
      out.push({
        inlineData: { mimeType: part.mimeType, data: base64 }
      });
    } else if (part.kind === "image_base64" || part.kind === "file_base64") {
      out.push({
        inlineData: { mimeType: part.mimeType, data: part.base64 }
      });
    }
  }
  return out;
}

function getSiteOrigin(req) {
  if (process.env.OPENROUTER_SITE_URL) {
    return process.env.OPENROUTER_SITE_URL;
  }
  const origin = req.headers?.origin;
  if (typeof origin === "string" && origin.startsWith("http")) {
    return origin;
  }
  const host = req.headers?.host;
  if (typeof host === "string" && host) {
    return `https://${host}`;
  }
  return "";
}

function isRetryableStatus(status) {
  return (
    status === 402 ||
    status === 404 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

async function callOpenAICompatible({
  providerName,
  endpoint,
  apiKey,
  model,
  normalizedParts,
  extraHeaders = {},
  timeoutMs
}) {
  const openAIParts = toOpenAIParts(normalizedParts);
  const body = {
    model,
    temperature: 0.1,
    messages: [
      { role: "system", content: SYSTEM_INSTRUCTION },
      { role: "user", content: openAIParts }
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "business_listing_extraction",
        strict: true,
        schema: outputSchema
      }
    }
  };

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...extraHeaders
      },
      body: JSON.stringify(body)
    },
    timeoutMs,
    `${providerName} (${model})`
  );

  const responseText = await response.text();
  let payload = null;
  try {
    payload = responseText ? JSON.parse(responseText) : {};
  } catch {
    const err = new Error(`${providerName} (${model}) returned invalid response (${response.status}).`);
    err.status = response.status;
    err.retryable = isRetryableStatus(response.status);
    throw err;
  }

  if (!response.ok) {
    const message =
      payload?.error?.message ||
      payload?.error ||
      `${providerName} (${model}) failed (${response.status}).`;
    const err = new Error(typeof message === "string" ? message : JSON.stringify(message));
    err.status = response.status;
    err.retryable = isRetryableStatus(response.status);
    throw err;
  }

  const text = extractMessageText(payload?.choices?.[0]?.message?.content);
  if (!text.trim()) {
    const err = new Error(`${providerName} (${model}) returned an empty response.`);
    err.retryable = true;
    throw err;
  }

  return normalizeOutput(parseJsonResponse(text));
}

async function callGeminiRest({ apiKey, model, normalizedParts, timeoutMs }) {
  const parts = await toGeminiParts(normalizedParts);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json"
        }
      })
    },
    timeoutMs,
    `Gemini (${model})`
  );

  const responseText = await response.text();
  let payload = null;
  try {
    payload = responseText ? JSON.parse(responseText) : {};
  } catch {
    const err = new Error(`Gemini (${model}) returned invalid response (${response.status}).`);
    err.status = response.status;
    err.retryable = isRetryableStatus(response.status);
    throw err;
  }

  if (!response.ok) {
    const message =
      payload?.error?.message ||
      `Gemini (${model}) failed (${response.status}).`;
    const err = new Error(typeof message === "string" ? message : JSON.stringify(message));
    err.status = response.status;
    err.retryable = isRetryableStatus(response.status);
    throw err;
  }

  const text = payload?.candidates?.[0]?.content?.parts
    ?.map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("\n") || "";

  if (!text.trim()) {
    const err = new Error(`Gemini (${model}) returned an empty response.`);
    err.retryable = true;
    throw err;
  }

  return normalizeOutput(parseJsonResponse(text));
}

async function buildAttemptQueue(req, hasImageInput) {
  const order = parseList(process.env.PROVIDER_ORDER, DEFAULT_PROVIDER_ORDER.split(","))
    .map((s) => s.toLowerCase());

  const autoDiscover = cleanString(process.env.AUTO_DISCOVER_FREE_MODELS).toLowerCase() !== "false";
  const siteOrigin = getSiteOrigin(req);
  const attempts = [];

  for (const name of order) {
    if (name === "gemini" && process.env.GEMINI_API_KEY) {
      const configured = cleanString(process.env.GEMINI_MODELS || process.env.GEMINI_MODEL);
      const useAuto = !configured || configured.toLowerCase() === "auto" || autoDiscover;
      const envModels = configured && configured.toLowerCase() !== "auto" ? parseList(configured, []) : [];
      const discovered = useAuto ? await discoverGeminiFreeModels(process.env.GEMINI_API_KEY) : [];
      const models = dedupeStrings([...envModels, ...discovered, ...DEFAULT_GEMINI_MODELS]);

      for (const model of models) {
        attempts.push({
          provider: "gemini",
          model,
          run: (normalizedParts, timeoutMs) =>
            callGeminiRest({
              apiKey: process.env.GEMINI_API_KEY,
              model,
              normalizedParts,
              timeoutMs
            })
        });
      }
    } else if (name === "openrouter" && process.env.OPENROUTER_API_KEY) {
      const configured = cleanString(process.env.OPENROUTER_MODELS || process.env.OPENROUTER_MODEL);
      const useAuto = !configured || configured.toLowerCase() === "auto" || autoDiscover;
      const envModels = configured && configured.toLowerCase() !== "auto" ? parseList(configured, []) : [];
      const discovered = useAuto ? await discoverOpenRouterFreeModels(hasImageInput) : [];
      const models = dedupeStrings([...envModels, ...discovered, ...DEFAULT_OPENROUTER_MODELS]);

      const extraHeaders = {
        "X-Title": process.env.OPENROUTER_APP_NAME || "Dev Saidul Mm Helper"
      };
      if (siteOrigin) extraHeaders["HTTP-Referer"] = siteOrigin;

      for (const model of models) {
        attempts.push({
          provider: "openrouter",
          model,
          run: (normalizedParts, timeoutMs) =>
            callOpenAICompatible({
              providerName: "OpenRouter",
              endpoint: OPENROUTER_API_URL,
              apiKey: process.env.OPENROUTER_API_KEY,
              model,
              normalizedParts,
              extraHeaders,
              timeoutMs
            })
        });
      }
    } else if (name === "freellm" && process.env.FREE_LLM_API_KEY && process.env.FREE_LLM_BASE_URL) {
      const baseUrl = process.env.FREE_LLM_BASE_URL.replace(/\/+$/, "");
      const endpoint = baseUrl.endsWith("/chat/completions")
        ? baseUrl
        : `${baseUrl}/chat/completions`;
      const models = parseList(
        process.env.FREE_LLM_MODELS || process.env.FREE_LLM_MODEL,
        DEFAULT_FREELLM_MODELS
      );

      for (const model of models) {
        attempts.push({
          provider: "freellm",
          model,
          run: (normalizedParts, timeoutMs) =>
            callOpenAICompatible({
              providerName: "FreeLLMAPI",
              endpoint,
              apiKey: process.env.FREE_LLM_API_KEY,
              model,
              normalizedParts,
              timeoutMs
            })
        });
      }
    }
  }

  return attempts;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const auth = await verifySupabaseAuth(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const startTime = Date.now();

  try {
    let body;
    try {
      body = readRequestBody(req);
    } catch {
      return res.status(400).json({ error: "Invalid JSON request body." });
    }

    const { parts: incoming, phase } = body;
    if (!Array.isArray(incoming) || incoming.length === 0) {
      return res.status(400).json({
        error: "Invalid input. অন্তত একটি Picture, Document অথবা Prompt দিন।"
      });
    }
    if (incoming.length > MAX_PARTS) {
      return res.status(400).json({
        error: `একসাথে সর্বোচ্চ ${MAX_PARTS} টি item পাঠানো যাবে।`
      });
    }

    const resolved = await runWithConcurrency(incoming, PROCESS_CONCURRENCY, async (part) => {
      if (part?.text && typeof part.text === "string") {
        return part.text.trim() ? { kind: "text", text: part.text } : null;
      }
      if (part?.cloudFile?.url && part?.cloudFile?.mimeType) {
        return await processCloudFile(
          part.cloudFile.url,
          part.cloudFile.mimeType,
          part.cloudFile.name
        );
      }
      if (part?.inlineData?.data && part?.inlineData?.mimeType) {
        const mime = part.inlineData.mimeType.split(";")[0].trim().toLowerCase();
        if (mime.startsWith("image/")) {
          return {
            kind: "image_base64",
            mimeType: mime,
            base64: part.inlineData.data,
            fileName: part.inlineData.name || "image"
          };
        }
        return {
          kind: "file_base64",
          mimeType: mime,
          base64: part.inlineData.data,
          fileName: part.inlineData.name || "document.pdf"
        };
      }
      throw new Error("Unsupported AI input part.");
    });

    const normalizedParts = resolved.filter(Boolean);
    if (!normalizedParts.length) {
      return res.status(400).json({
        error: "ফাইল বা Prompt থেকে কোনো valid তথ্য পাওয়া যায়নি।"
      });
    }

    const hasImageInput = normalizedParts.some(
      (p) => p.kind === "image_url" || p.kind === "image_base64"
    );

    const attempts = await buildAttemptQueue(req, hasImageInput);
    if (attempts.length === 0) {
      return res.status(500).json({
        error: "Vercel Environment Variables-এ অন্তত একটি API key সেট করা হয়নি (GEMINI_API_KEY, OPENROUTER_API_KEY, অথবা FREE_LLM_API_KEY + FREE_LLM_BASE_URL)।"
      });
    }

    const errors = [];
    for (let i = 0; i < attempts.length; i++) {
      const elapsed = Date.now() - startTime;
      const remaining = TOTAL_BUDGET_MS - elapsed;
      if (remaining < 3000) {
        errors.push("Timeout budget exhausted before trying remaining free models.");
        break;
      }

      const attempt = attempts[i];
      const timeoutMs = Math.min(PER_ATTEMPT_TIMEOUT_MS, remaining);

      try {
        const data = await attempt.run(normalizedParts, timeoutMs);
        return res.status(200).json({
          data,
          provider: attempt.provider,
          model: attempt.model,
          fallbackUsed: i > 0,
          attemptsTried: i + 1,
          totalCandidates: attempts.length,
          phase: Number.isInteger(phase) ? phase : undefined
        });
      } catch (err) {
        console.error(`Auto-test failed on ${attempt.provider}/${attempt.model}:`, err.message);
        errors.push(`${attempt.provider}/${attempt.model}: ${err.message}`);
        if (err.status === 400) {
          break;
        }
      }
    }

    return res.status(502).json({
      error: `সব free model টেস্ট করেও কোনোটি কাজ করেনি। Details: ${errors.join(" | ")}`
    });
  } catch (error) {
    console.error("API handler error:", error);
    return res.status(500).json({
      error: error.message || "তথ্য আনা যায়নি। API key, model এবং ফাইলের format পরীক্ষা করুন।"
    });
  }
}
