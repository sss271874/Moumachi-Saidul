"use strict";

/* =========================================
   00. CONSTANTS & STATE
========================================= */

const TOTAL_PHASES = 10;
const UPLOAD_CONCURRENCY = 3;
const AI_PHASE_CONCURRENCY = 3;
const LARGE_TEXT_THRESHOLD = 200 * 1024; // 200 KB: offload huge text to Vercel Blob
const MAX_IMAGE_DIMENSION = 2048;
const IMAGE_COMPRESS_THRESHOLD = 2 * 1024 * 1024; // 2 MB fallback when re-uploading non-Cloudinary blobs
const PHASE_STORAGE_MODE_KEY = "phaseStorageMode";
const OUTPUT_STORAGE_KEY = "generatedOutputsV2";
const PROMPT_STORAGE_KEY = "aiPrompt";

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
const ALLOWED_DOC_EXTS = new Set(["pdf", "doc", "docx", "txt", "xls", "xlsx", "ppt", "pptx"]);

const SCRIPT_CDNS = {
  mammoth: {
    url: "https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js",
    check: () => Boolean(window.mammoth)
  },
  xlsx: {
    url: "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js",
    check: () => Boolean(window.XLSX)
  },
  jszip: {
    url: "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js",
    check: () => Boolean(window.JSZip)
  }
};

const scriptLoadPromises = new Map();

function loadExternalScript(key) {
  const entry = SCRIPT_CDNS[key];
  if (!entry) return Promise.reject(new Error(`Unknown library: ${key}`));
  if (entry.check()) return Promise.resolve();
  if (scriptLoadPromises.has(key)) return scriptLoadPromises.get(key);

  const promise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = entry.url;
    script.async = true;
    script.crossOrigin = "anonymous";
    script.onload = () => {
      if (entry.check()) resolve();
      else reject(new Error(`${key} loaded but failed to initialize.`));
    };
    script.onerror = () => {
      scriptLoadPromises.delete(key);
      reject(new Error(`Failed to load ${key} reader. Check internet connection and try again.`));
    };
    document.head.appendChild(script);
  });

  scriptLoadPromises.set(key, promise);
  return promise;
}

// App runtime state
const phasePhotos = Array.from({ length: TOTAL_PHASES }, () => []);
let documents = [];
const phaseOutputs = Array.from({ length: TOTAL_PHASES }, () => null);
const phaseRunStates = Array.from({ length: TOTAL_PHASES }, () => ({
  state: "ready",
  message: "",
  isError: false
}));
const phaseRefs = {
  inputs: [],
  outputs: [],
  inputPills: [],
  outputPills: []
};

let phaseStorageMode = localStorage.getItem(PHASE_STORAGE_MODE_KEY) === "name-prefix"
  ? "name-prefix"
  : "file-type";
let currentCloudUser = null;
let loadedCloudUserId = null;
let activeCloudLoadPromise = null;
let isGeneratingAI = false;
let blobUploader = null;

/* =========================================
   01. LANGUAGE & THEME
========================================= */

const languageToggle = document.getElementById("languageToggle");
const themeToggle = document.getElementById("themeToggle");
const themeColorMeta = document.querySelector('meta[name="theme-color"]');

let currentLanguage = localStorage.getItem("websiteLanguage") === "en" ? "en" : "bn";
let currentTheme = localStorage.getItem("websiteTheme") === "light" ? "light" : "dark";

function translate(en, bn) {
  return currentLanguage === "bn" ? bn : en;
}

function formatNum(value) {
  const num = Number(value) || 0;
  return currentLanguage === "bn" ? num.toLocaleString("bn-BD") : String(num);
}

function updateTheme() {
  const isLight = currentTheme === "light";
  document.documentElement.classList.toggle("light-boot", isLight);
  document.body.classList.toggle("light", isLight);
  if (themeColorMeta) {
    themeColorMeta.setAttribute("content", isLight ? "#f3f5f9" : "#0b0b0f");
  }
  themeToggle.textContent = isLight ? "🌙 Dark Mode" : "☀️ Light Mode";
  localStorage.setItem("websiteTheme", currentTheme);
}

themeToggle.addEventListener("click", () => {
  currentTheme = currentTheme === "dark" ? "light" : "dark";
  updateTheme();
});

function updateStaticTranslations() {
  document.documentElement.lang = currentLanguage;
  document.querySelectorAll("[data-en]").forEach((el) => {
    const val = el.getAttribute(`data-${currentLanguage}`);
    if (val !== null) el.textContent = val;
  });
  document.querySelectorAll("[data-placeholder-en]").forEach((el) => {
    el.placeholder = el.getAttribute(`data-placeholder-${currentLanguage}`) || "";
  });
  languageToggle.textContent = currentLanguage === "bn" ? "English" : "বাংলা";
}

function updateLanguage() {
  updateStaticTranslations();
  updateAuthUI(true);
  updateAllCounts();
  updateSaveStatus(lastSaveState);
  updateAllOutputLanguage();
  updateNavPills();
  localStorage.setItem("websiteLanguage", currentLanguage);
}

languageToggle.addEventListener("click", () => {
  currentLanguage = currentLanguage === "bn" ? "en" : "bn";
  updateLanguage();
});

/* =========================================
   02. COMMON HELPERS
========================================= */

function getExtension(filename) {
  const str = String(filename || "");
  return str.includes(".") ? str.split(".").pop().toLowerCase() : "";
}

function formatSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(2)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function setStatus(element, message, isError = false) {
  if (!element) return;
  element.textContent = message || "";
  element.classList.toggle("is-error", Boolean(isError));
}

function safeString(value) {
  if (Array.isArray(value)) return value.join(", ");
  if (value === null || value === undefined) return "";
  return String(value);
}

function isSupportedImageFile(file) {
  if (ALLOWED_IMAGE_TYPES.has(file.type)) return true;
  if (!file.type || file.type === "application/octet-stream") {
    return ALLOWED_IMAGE_EXTS.has(getExtension(file.name));
  }
  return false;
}

function inferImageMimeType(file) {
  if (ALLOWED_IMAGE_TYPES.has(file.type)) return file.type;
  const ext = getExtension(file.name);
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  return "image/jpeg";
}

function getCloudinaryTransformedUrl(rawUrl, transform) {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") {
    return rawUrl;
  }
  const marker = "/image/upload/";
  const idx = parsed.pathname.indexOf(marker);
  if (idx === -1) return rawUrl;
  const after = parsed.pathname.slice(idx + marker.length);
  const slashIdx = after.indexOf("/");
  if (slashIdx !== -1) {
    const firstSegment = after.slice(0, slashIdx);
    // Skip if already transformed (e.g., c_limit,w_420,q_auto)
    if (/^(?:c|w|h|q|f|g|ar|dpr|fl|e|r|b|t)_[^/]+(?:,(?:c|w|h|q|f|g|ar|dpr|fl|e|r|b|t)_[^/]+)*$/.test(firstSegment)) {
      return rawUrl;
    }
  }
  parsed.pathname = parsed.pathname.slice(0, idx + marker.length) + transform + "/" + after;
  return parsed.toString();
}

function isDirectCloudinaryImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "res.cloudinary.com" &&
      /^\/[a-zA-Z0-9_-]+\/image\/upload\//.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function loop() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, Math.max(items.length, 0)) },
    () => loop()
  );
  await Promise.all(workers);
  return results;
}

const copyButtonTimers = new WeakMap();

async function copyTextWithFallback(text, button, doneLabel = "Copied", resetLabel = "Copy") {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    const temp = document.createElement("textarea");
    temp.value = text;
    temp.setAttribute("readonly", "");
    temp.style.position = "fixed";
    temp.style.opacity = "0";
    document.body.appendChild(temp);
    temp.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    temp.remove();
  }

  if (button && ok) {
    const existing = copyButtonTimers.get(button);
    if (existing) clearTimeout(existing);
    button.textContent = doneLabel;
    const timer = setTimeout(() => {
      button.textContent = resetLabel;
      copyButtonTimers.delete(button);
    }, 1200);
    copyButtonTimers.set(button, timer);
  }
  return ok;
}

function getStorageError(error) {
  console.error("Storage error:", error);
  if (error?.name === "QuotaExceededError" || error?.name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return translate(
      "Browser storage is full. Free up storage space and try again.",
      "Browser Storage পূর্ণ। Storage খালি করে আবার চেষ্টা করুন।"
    );
  }
  if (error?.name === "DataCloneError") {
    return translate(
      "This file could not be stored by the browser.",
      "এই ফাইলটি Browser Storage-এ সংরক্ষণ করা যায়নি।"
    );
  }
  return translate(
    "Storage failed: " + (error?.message || "Unknown error"),
    "সংরক্ষণ ব্যর্থ: " + (error?.message || "অজানা সমস্যা")
  );
}

/* =========================================
   03. INDEXEDDB (PROMPT + CACHED OUTPUTS)
========================================= */

const DB_NAME = "DevSaidulHelperDB";
const DB_VERSION = 2;
const FILE_STORE = "files";
const SETTINGS_STORE = "settings";

let db = null;

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error("IndexedDB is not supported in this browser."));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const database = event.target.result;
      if (!database.objectStoreNames.contains(FILE_STORE)) {
        const store = database.createObjectStore(FILE_STORE, { keyPath: "id", autoIncrement: true });
        store.createIndex("kind", "kind", { unique: false });
      }
      if (!database.objectStoreNames.contains(SETTINGS_STORE)) {
        database.createObjectStore(SETTINGS_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = (event) => {
      db = event.target.result;
      db.onversionchange = () => {
        db.close();
        console.warn("Database version changed. Reload the page.");
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => console.warn("Database upgrade is blocked by another tab.");
  });
}

function getSetting(key, fallback = "") {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error("Database is not initialized."));
      return;
    }
    const tx = db.transaction(SETTINGS_STORE, "readonly");
    const req = tx.objectStore(SETTINGS_STORE).get(key);
    let value = fallback;
    req.onsuccess = () => {
      value = req.result?.value ?? fallback;
    };
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Read transaction aborted."));
  });
}

function saveSetting(key, value) {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error("Database is not initialized."));
      return;
    }
    const tx = db.transaction(SETTINGS_STORE, "readwrite");
    tx.objectStore(SETTINGS_STORE).put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Write transaction aborted."));
  });
}

/* =========================================
   04. BUILD 10-PHASE WORKSPACE
========================================= */

const inputSection = document.getElementById("inputSection");
const outputSection = document.getElementById("outputSection");
const inputViewport = document.getElementById("inputViewport");
const inputPhaseTrack = document.getElementById("inputPhaseTrack");
const inputNavPills = document.getElementById("inputNavPills");
const inputScrollLeftBtn = document.getElementById("inputScrollLeftBtn");
const inputScrollRightBtn = document.getElementById("inputScrollRightBtn");
const inputSummaryBadge = document.getElementById("inputSummaryBadge");

const outputViewport = document.getElementById("outputViewport");
const outputPhaseTrack = document.getElementById("outputPhaseTrack");
const outputNavPills = document.getElementById("outputNavPills");
const outputScrollLeftBtn = document.getElementById("outputScrollLeftBtn");
const outputScrollRightBtn = document.getElementById("outputScrollRightBtn");
const outputSummaryBadge = document.getElementById("outputSummaryBadge");

const sharedDocumentSlot = document.getElementById("sharedDocumentSlot");
const promptInput = document.getElementById("promptInput");
const characterCount = document.getElementById("characterCount");
const saveStatus = document.getElementById("saveStatus");
const clearPrompt = document.getElementById("clearPrompt");
const promptStatus = document.getElementById("promptStatus");

const generateOutputButton = document.getElementById("generateOutput");
const generateQueueHint = document.getElementById("generateQueueHint");
const aiStatus = document.getElementById("aiStatus");

const sharedDocRefs = {
  documentInput: null,
  documentDropZone: null,
  documentCount: null,
  clearDocuments: null,
  documentStatus: null,
  documentList: null
};

function createUploadBlock(config) {
  const block = document.createElement("div");
  block.className = "phase-block";

  if (config.headingEn) {
    const heading = document.createElement("div");
    heading.className = "block-heading";
    const h3 = document.createElement("h3");
    h3.setAttribute("data-en", config.headingEn);
    h3.setAttribute("data-bn", config.headingBn);
    h3.textContent = translate(config.headingEn, config.headingBn);
    heading.appendChild(h3);
    block.appendChild(heading);
  }

  const label = document.createElement("label");
  label.className = "upload-box";
  label.htmlFor = config.inputId;

  const icon = document.createElement("div");
  icon.className = "upload-icon";
  icon.textContent = config.icon;

  const title = document.createElement("strong");
  title.setAttribute("data-en", config.titleEn);
  title.setAttribute("data-bn", config.titleBn);
  title.textContent = translate(config.titleEn, config.titleBn);

  const hint = document.createElement("span");
  hint.setAttribute("data-en", config.hintEn);
  hint.setAttribute("data-bn", config.hintBn);
  hint.textContent = translate(config.hintEn, config.hintBn);

  const types = document.createElement("span");
  types.className = "file-types";
  types.textContent = config.types;

  const input = document.createElement("input");
  input.id = config.inputId;
  input.type = "file";
  input.accept = config.accept;
  input.multiple = true;
  input.hidden = true;

  label.append(icon, title, hint, types, input);

  const infoRow = document.createElement("div");
  infoRow.className = "upload-info";

  const countSpan = document.createElement("span");
  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "clear-btn";
  clearBtn.disabled = true;
  clearBtn.setAttribute("data-en", "Clear All");
  clearBtn.setAttribute("data-bn", "Clear All");
  clearBtn.textContent = "Clear All";

  infoRow.append(countSpan, clearBtn);

  const statusDiv = document.createElement("div");
  statusDiv.className = "status-message";
  statusDiv.setAttribute("role", "status");

  const listContainer = document.createElement("div");
  listContainer.className = config.listClass;

  block.append(label, infoRow, statusDiv, listContainer);

  return {
    block,
    dropZone: label,
    input,
    countSpan,
    clearBtn,
    statusDiv,
    listContainer
  };
}

function buildInputPhaseCard(phaseNumber) {
  const card = document.createElement("section");
  card.className = "phase-column input-phase-compact";
  card.id = `inputPhase${phaseNumber}`;
  card.dataset.phase = String(phaseNumber);
  card.dataset.kind = "input";

  const header = document.createElement("div");
  header.className = "phase-header";

  const headerLeft = document.createElement("div");
  headerLeft.className = "phase-header-left";

  const num = document.createElement("div");
  num.className = "phase-number";
  num.textContent = String(phaseNumber).padStart(2, "0");

  const titleWrap = document.createElement("div");
  titleWrap.className = "phase-title-wrap";

  const h2 = document.createElement("h2");
  h2.setAttribute("data-en", `Input Phase ${phaseNumber}`);
  h2.setAttribute("data-bn", `Input Phase ${phaseNumber}`);
  h2.textContent = `Input Phase ${phaseNumber}`;

  const desc = document.createElement("p");
  desc.setAttribute("data-en", `Pictures → Output Phase ${phaseNumber}`);
  desc.setAttribute("data-bn", `ছবি → Output Phase ${phaseNumber}`);
  desc.textContent = translate(
    `Pictures → Output Phase ${phaseNumber}`,
    `ছবি → Output Phase ${phaseNumber}`
  );

  titleWrap.append(h2, desc);
  headerLeft.append(num, titleWrap);

  const badge = document.createElement("span");
  badge.className = "phase-badge";
  badge.textContent = "0";

  header.append(headerLeft, badge);
  card.appendChild(header);

  // Uniform Picture Storage for every Input Phase (1..10)
  const photoUI = createUploadBlock({
    headingEn: "Picture Storage",
    headingBn: "ছবি সংরক্ষণ",
    inputId: `imageInput_${phaseNumber}`,
    icon: "🖼️",
    titleEn: "Choose Pictures",
    titleBn: "ছবি নির্বাচন করুন",
    hintEn: "Click or drag & drop pictures",
    hintBn: "Click অথবা ছবি Drag & Drop করুন",
    types: "JPG, PNG, WEBP",
    accept: "image/jpeg,image/png,image/webp",
    listClass: "image-grid"
  });
  card.appendChild(photoUI.block);

  return {
    card,
    badge,
    imageInput: photoUI.input,
    imageDropZone: photoUI.dropZone,
    imageCount: photoUI.countSpan,
    clearPhotos: photoUI.clearBtn,
    photoStatus: photoUI.statusDiv,
    imagePreview: photoUI.listContainer
  };
}

function buildSharedDocumentStorage() {
  const docUI = createUploadBlock({
    headingEn: "",
    headingBn: "",
    inputId: "documentInput_shared",
    icon: "📁",
    titleEn: "Choose Shared Documents",
    titleBn: "Shared ডকুমেন্ট নির্বাচন করুন",
    hintEn: "Click or drag & drop documents (used by OpenRouter AI for all phases 1–10)",
    hintBn: "Click অথবা Document Drag & Drop করুন (সব Phase ১–১০ এর জন্য OpenRouter AI-তে যাবে)",
    types: "PDF, DOC, DOCX, TXT, XLS, XLSX, PPT, PPTX",
    accept: ".pdf,.doc,.docx,.txt,.xls,.xlsx,.ppt,.pptx",
    listClass: "document-list"
  });

  if (sharedDocumentSlot) {
    sharedDocumentSlot.replaceChildren(docUI.block);
  }

  sharedDocRefs.documentInput = docUI.input;
  sharedDocRefs.documentDropZone = docUI.dropZone;
  sharedDocRefs.documentCount = docUI.countSpan;
  sharedDocRefs.clearDocuments = docUI.clearBtn;
  sharedDocRefs.documentStatus = docUI.statusDiv;
  sharedDocRefs.documentList = docUI.listContainer;
}

function buildOutputPhaseCard(phaseNumber) {
  const card = document.createElement("section");
  card.className = "phase-column output-phase-card";
  card.id = `outputPhase${phaseNumber}`;
  card.dataset.phase = String(phaseNumber);
  card.dataset.kind = "output";

  const header = document.createElement("div");
  header.className = "phase-header";

  const headerLeft = document.createElement("div");
  headerLeft.className = "phase-header-left";

  const num = document.createElement("div");
  num.className = "phase-number";
  num.textContent = String(phaseNumber).padStart(2, "0");

  const titleWrap = document.createElement("div");
  titleWrap.className = "phase-title-wrap";

  const h2 = document.createElement("h2");
  h2.textContent = `Output Phase ${phaseNumber}`;

  const desc = document.createElement("p");
  desc.setAttribute("data-en", `From Input ${phaseNumber} + Shared Docs & Prompt`);
  desc.setAttribute("data-bn", `Input ${phaseNumber} + Shared Docs ও Prompt থেকে`);
  desc.textContent = translate(
    `From Input ${phaseNumber} + Shared Docs & Prompt`,
    `Input ${phaseNumber} + Shared Docs ও Prompt থেকে`
  );

  titleWrap.append(h2, desc);
  headerLeft.append(num, titleWrap);

  const badge = document.createElement("span");
  badge.className = "phase-badge";
  badge.textContent = "Ready";

  header.append(headerLeft, badge);

  const phaseStatus = document.createElement("div");
  phaseStatus.className = "output-phase-status";
  phaseStatus.setAttribute("role", "status");

  const outputFields = document.createElement("div");
  outputFields.className = "output-fields";
  outputFields.id = `outputFields_${phaseNumber}`;
  outputFields.setAttribute("aria-live", "polite");

  const copyAllRow = document.createElement("div");
  copyAllRow.className = "copy-all-row";

  const copyAllActions = document.createElement("div");
  copyAllActions.className = "copy-all-actions";

  const copyAllBtn = document.createElement("button");
  copyAllBtn.type = "button";
  copyAllBtn.className = "copy-all-btn";
  copyAllBtn.disabled = true;
  copyAllBtn.textContent = "Copy All (1–9)";

  const clearOutputBtn = document.createElement("button");
  clearOutputBtn.type = "button";
  clearOutputBtn.className = "clear-btn";
  clearOutputBtn.disabled = true;
  clearOutputBtn.textContent = "Clear";

  copyAllActions.append(copyAllBtn, clearOutputBtn);

  const copyStatus = document.createElement("span");
  copyStatus.className = "copy-status";

  copyAllRow.append(copyAllActions, copyStatus);

  card.append(header, phaseStatus, outputFields, copyAllRow);

  return {
    card,
    badge,
    phaseStatus,
    outputFields,
    copyAllBtn,
    clearOutputBtn,
    copyStatus
  };
}

function scrollToCardInViewport(viewport, card) {
  if (!viewport || !card) return;
  const vpRect = viewport.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const targetLeft = Math.max(0, viewport.scrollLeft + (cardRect.left - vpRect.left) - 18);
  viewport.scrollTo({ left: targetLeft, behavior: "smooth" });
}

function buildWorkspaceDOM() {
  const inputTrackFrag = document.createDocumentFragment();
  const inputPillFrag = document.createDocumentFragment();

  // 1) Input Phases 1..10 (Picture Storage only)
  for (let p = 1; p <= TOTAL_PHASES; p++) {
    const refs = buildInputPhaseCard(p);
    phaseRefs.inputs.push(refs);
    inputTrackFrag.appendChild(refs.card);

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "nav-pill input-pill";
    pill.textContent = `${p}`;
    pill.title = `Input Phase ${p}`;
    pill.addEventListener("click", () => scrollToCardInViewport(inputViewport, refs.card));
    phaseRefs.inputPills.push(pill);
    inputPillFrag.appendChild(pill);
  }

  inputPhaseTrack.replaceChildren(inputTrackFrag);
  inputNavPills.replaceChildren(inputPillFrag);

  // 2) Single Fixed Shared Document Storage
  buildSharedDocumentStorage();

  // 3) Output Phases 1..10 (1-to-1 with Input Phases)
  const outputTrackFrag = document.createDocumentFragment();
  const outputPillFrag = document.createDocumentFragment();

  for (let p = 1; p <= TOTAL_PHASES; p++) {
    const refs = buildOutputPhaseCard(p);
    phaseRefs.outputs.push(refs);
    outputTrackFrag.appendChild(refs.card);

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "nav-pill output-pill";
    pill.textContent = `${p}`;
    pill.title = `Output Phase ${p}`;
    pill.addEventListener("click", () => scrollToCardInViewport(outputViewport, refs.card));
    phaseRefs.outputPills.push(pill);
    outputPillFrag.appendChild(pill);
  }

  outputPhaseTrack.replaceChildren(outputTrackFrag);
  outputNavPills.replaceChildren(outputPillFrag);
}

if (inputScrollLeftBtn) {
  inputScrollLeftBtn.addEventListener("click", () => {
    const step = Math.max(300, Math.round(inputViewport.clientWidth * 0.72));
    inputViewport.scrollBy({ left: -step, behavior: "smooth" });
  });
}

if (inputScrollRightBtn) {
  inputScrollRightBtn.addEventListener("click", () => {
    const step = Math.max(300, Math.round(inputViewport.clientWidth * 0.72));
    inputViewport.scrollBy({ left: step, behavior: "smooth" });
  });
}

if (outputScrollLeftBtn) {
  outputScrollLeftBtn.addEventListener("click", () => {
    const step = Math.max(320, Math.round(outputViewport.clientWidth * 0.72));
    outputViewport.scrollBy({ left: -step, behavior: "smooth" });
  });
}

if (outputScrollRightBtn) {
  outputScrollRightBtn.addEventListener("click", () => {
    const step = Math.max(320, Math.round(outputViewport.clientWidth * 0.72));
    outputViewport.scrollBy({ left: step, behavior: "smooth" });
  });
}

// Build DOM immediately so Input (1–10), Shared Controls, and Output (1–10) render on first paint
buildWorkspaceDOM();

function getActivePhotoPhases() {
  const active = [];
  for (let p = 1; p <= TOTAL_PHASES; p++) {
    if (phasePhotos[p - 1].length > 0) active.push(p);
  }
  return active;
}

function updateGenerateQueueHint() {
  if (!generateQueueHint) return;
  const active = getActivePhotoPhases();
  const hasPrompt = Boolean(promptInput && promptInput.value.trim());
  const hasDocs = documents.length > 0;

  if (active.length > 0) {
    const listText = active.map((p) => formatNum(p)).join(", ");
    generateQueueHint.textContent = translate(
      `Ready: ${active.join(", ")} (1 → 1)`,
      `তৈরি হবে: Phase ${listText} (১ → ১)`
    );
    generateQueueHint.classList.remove("is-empty");
  } else if (hasDocs || hasPrompt) {
    generateQueueHint.textContent = translate(
      "Docs/Prompt only → Output 1",
      "শুধু Docs/Prompt → Output ১"
    );
    generateQueueHint.classList.remove("is-empty");
  } else {
    generateQueueHint.textContent = translate(
      "Add pictures in Input (1–10)",
      "Input (১–১০)-এ ছবি যোগ করুন"
    );
    generateQueueHint.classList.add("is-empty");
  }
}

function updateNavPills() {
  let totalPics = 0;
  let activeInputPhases = 0;
  let completedOutputs = 0;

  for (let i = 0; i < TOTAL_PHASES; i++) {
    const photoCount = phasePhotos[i].length;
    totalPics += photoCount;
    if (photoCount > 0) activeInputPhases++;

    const inPill = phaseRefs.inputPills[i];
    if (inPill) {
      inPill.textContent = photoCount > 0 ? `${i + 1} (${photoCount})` : `${i + 1}`;
      inPill.classList.toggle("has-items", photoCount > 0);
    }

    const inBadge = phaseRefs.inputs[i]?.badge;
    if (inBadge) {
      inBadge.textContent = translate(
        photoCount === 1 ? "1 pic" : `${photoCount} pics`,
        `${formatNum(photoCount)} ছবি`
      );
      inBadge.classList.toggle("done", photoCount > 0);
    }

    const outPill = phaseRefs.outputPills[i];
    const hasOut = Boolean(phaseOutputs[i]);
    if (hasOut) completedOutputs++;
    const isErr = phaseRunStates[i].state === "error";
    if (outPill) {
      outPill.textContent = hasOut && !isErr ? `${i + 1} ✓` : `${i + 1}`;
      outPill.classList.toggle("has-items", hasOut && !isErr);
      outPill.classList.toggle("is-error", isErr);
    }
  }

  if (inputSummaryBadge) {
    inputSummaryBadge.textContent = translate(
      `${activeInputPhases} phase(s) • ${totalPics} pic(s)`,
      `${formatNum(activeInputPhases)} Phase • ${formatNum(totalPics)} ছবি`
    );
  }

  if (outputSummaryBadge) {
    outputSummaryBadge.textContent = translate(
      `${completedOutputs}/${TOTAL_PHASES} done`,
      `${formatNum(completedOutputs)}/${formatNum(TOTAL_PHASES)} সম্পন্ন`
    );
  }

  updateGenerateQueueHint();
}

/* =========================================
   05. CLOUD DATABASE + AUTHENTICATION
========================================= */

const cloudConfig = window.DEV_SAIDUL_CONFIG || {};
const cloudConfigReady = Boolean(
  cloudConfig.SUPABASE_URL &&
    cloudConfig.SUPABASE_PUBLISHABLE_KEY &&
    !cloudConfig.SUPABASE_PUBLISHABLE_KEY.includes("PASTE_") &&
    cloudConfig.CLOUDINARY_CLOUD_NAME &&
    cloudConfig.CLOUDINARY_UPLOAD_PRESET
);
const supabaseSdkReady = Boolean(window.supabase?.createClient);
const cloudReady = cloudConfigReady && supabaseSdkReady;
const cloudDB = cloudReady
  ? window.supabase.createClient(cloudConfig.SUPABASE_URL, cloudConfig.SUPABASE_PUBLISHABLE_KEY)
  : null;

const authForm = document.getElementById("authForm");
const authEmail = document.getElementById("authEmail");
const authPassword = document.getElementById("authPassword");
const authStatus = document.getElementById("authStatus");
const signInButton = document.getElementById("signInButton");
const signUpButton = document.getElementById("signUpButton");
const signOutButton = document.getElementById("signOutButton");

let authCustomMessage = null;

function showAuthStatus(message, isError = false, isDefault = false) {
  authCustomMessage = isDefault ? null : { message, isError };
  if (authStatus) {
    authStatus.textContent = message;
    authStatus.style.color = isError ? "var(--error)" : "";
  }
}

function updateAuthUI(keepDefaultOnly = false) {
  if (!authForm) return;
  const signedIn = Boolean(currentCloudUser);
  authEmail.hidden = signedIn;
  authPassword.hidden = signedIn;
  if (signInButton) signInButton.hidden = signedIn;
  signUpButton.hidden = signedIn;
  signOutButton.hidden = !signedIn;

  if (!keepDefaultOnly || !authCustomMessage) {
    if (!cloudConfigReady) {
      showAuthStatus(
        translate(
          "Set Supabase Publishable Key in config.js to enable Cloud Sync.",
          "config.js-এ Supabase Publishable Key বসালে Cloud Sync চালু হবে।"
        ),
        true,
        true
      );
    } else if (!supabaseSdkReady) {
      showAuthStatus(
        translate(
          "Supabase client library could not load. Check your internet connection and refresh.",
          "Supabase library লোড হয়নি। ইন্টারনেট সংযোগ যাচাই করে পেজ রিফ্রেশ করুন।"
        ),
        true,
        true
      );
    } else if (signedIn) {
      showAuthStatus(
        translate(
          `Signed in: ${currentCloudUser.email}. Cloud sync is active.`,
          `Signed in: ${currentCloudUser.email}। Cloud sync চালু আছে।`
        ),
        false,
        true
      );
    } else {
      showAuthStatus(
        translate(
          "Sign in to sync files across devices.",
          "সব ডিভাইসে ফাইল Sync করতে Login করুন।"
        ),
        false,
        true
      );
    }
  }
}

function resetCloudFilesInMemory() {
  for (let i = 0; i < TOTAL_PHASES; i++) {
    phasePhotos[i] = [];
  }
  documents = [];
  renderAllPhotos();
  renderDocuments();
  updateNavPills();
}

function parseCloudRow(row) {
  const rawType = String(row.file_type || "");
  const rawName = String(row.name || "");

  if (rawType === "document") {
    return {
      ...row,
      file_size: row.file_size ?? row.size ?? 0,
      displayName: rawName,
      kind: "document",
      phase: 0
    };
  }

  const typePhaseMatch = /^photo_p(\d+)$/.exec(rawType);
  if (typePhaseMatch) {
    const phase = Math.min(TOTAL_PHASES, Math.max(1, Number(typePhaseMatch[1]) || 1));
    return {
      ...row,
      file_size: row.file_size ?? row.size ?? 0,
      displayName: rawName,
      kind: "photo",
      phase
    };
  }

  if (rawType === "photo") {
    const prefixMatch = /^__p(\d+)__(.+)$/.exec(rawName);
    if (prefixMatch) {
      const phase = Math.min(TOTAL_PHASES, Math.max(1, Number(prefixMatch[1]) || 1));
      return {
        ...row,
        file_size: row.file_size ?? row.size ?? 0,
        displayName: prefixMatch[2],
        kind: "photo",
        phase
      };
    }
    return {
      ...row,
      file_size: row.file_size ?? row.size ?? 0,
      displayName: rawName,
      kind: "photo",
      phase: 1
    };
  }

  return null;
}

async function refreshCloudFiles(force = false) {
  if (!currentCloudUser) {
    loadedCloudUserId = null;
    resetCloudFilesInMemory();
    return;
  }
  if (!force && loadedCloudUserId === currentCloudUser.id) {
    return;
  }
  if (activeCloudLoadPromise) {
    return activeCloudLoadPromise;
  }

  const targetUserId = currentCloudUser.id;
  activeCloudLoadPromise = (async () => {
    const { data, error } = await cloudDB
      .from("files")
      .select("id,user_id,name,file_type,mime_type,file_size,cloudinary_url,public_id,created_at")
      .eq("user_id", targetUserId)
      .order("created_at", { ascending: true });

    if (error) throw error;
    if (!currentCloudUser || currentCloudUser.id !== targetUserId) return;

    const nextPhotos = Array.from({ length: TOTAL_PHASES }, () => []);
    const nextDocs = [];

    for (const row of data || []) {
      const parsed = parseCloudRow(row);
      if (!parsed) continue;
      if (parsed.kind === "document") {
        nextDocs.push(parsed);
      } else {
        nextPhotos[parsed.phase - 1].push(parsed);
      }
    }

    for (let i = 0; i < TOTAL_PHASES; i++) {
      phasePhotos[i] = nextPhotos[i];
    }
    documents = nextDocs;
    loadedCloudUserId = targetUserId;

    renderAllPhotos();
    renderDocuments();
    updateNavPills();
  })();

  try {
    await activeCloudLoadPromise;
  } finally {
    activeCloudLoadPromise = null;
  }
}

async function uploadToCloudinary(file) {
  const form = new FormData();
  form.append("file", file);
  form.append("upload_preset", cloudConfig.CLOUDINARY_UPLOAD_PRESET);
  const endpoint = `https://api.cloudinary.com/v1_1/${cloudConfig.CLOUDINARY_CLOUD_NAME}/auto/upload`;
  const response = await fetch(endpoint, { method: "POST", body: form });
  let result = {};
  try {
    result = await response.json();
  } catch {
    throw new Error(`Cloudinary upload failed (${response.status}).`);
  }
  if (!response.ok) {
    throw new Error(result.error?.message || `Cloudinary upload failed (${response.status}).`);
  }
  return result;
}

function buildCloudMetadataRow(entry, usePrefixMode) {
  const isDoc = entry.kind === "document";
  const phase = entry.phase || 1;
  let fileType = "document";
  let storedName = entry.file.name;

  if (!isDoc) {
    if (phase === 1) {
      fileType = "photo";
    } else if (usePrefixMode) {
      fileType = "photo";
      storedName = `__p${phase}__${entry.file.name}`;
    } else {
      fileType = `photo_p${phase}`;
    }
  }

  return {
    user_id: currentCloudUser.id,
    name: storedName,
    file_type: fileType,
    mime_type: isDoc
      ? entry.file.type || "application/octet-stream"
      : inferImageMimeType(entry.file),
    file_size: entry.file.size,
    cloudinary_url: entry.uploaded.secure_url,
    public_id: entry.uploaded.public_id
  };
}

function isCheckConstraintError(error) {
  const msg = String(error?.message || "").toLowerCase();
  return error?.code === "23514" || msg.includes("check constraint");
}

async function saveCloudMetadataBatch(entries) {
  if (!currentCloudUser) {
    throw new Error(translate("Please sign in to Cloud Account first.", "প্রথমে Cloud Account-এ Login করুন।"));
  }
  if (!entries.length) return [];

  const needsPhaseFallbackCheck = entries.some((e) => e.kind === "photo" && e.phase > 1);
  let usePrefix = phaseStorageMode === "name-prefix";
  let rows = entries.map((entry) => buildCloudMetadataRow(entry, usePrefix));

  let { data, error } = await cloudDB
    .from("files")
    .insert(rows)
    .select("id,user_id,name,file_type,mime_type,file_size,cloudinary_url,public_id,created_at");

  // Automatic fallback if Supabase table has CHECK (file_type IN ('photo','document'))
  if (error && needsPhaseFallbackCheck && !usePrefix && isCheckConstraintError(error)) {
    phaseStorageMode = "name-prefix";
    localStorage.setItem(PHASE_STORAGE_MODE_KEY, "name-prefix");
    usePrefix = true;
    rows = entries.map((entry) => buildCloudMetadataRow(entry, true));
    ({ data, error } = await cloudDB
      .from("files")
      .insert(rows)
      .select("id,user_id,name,file_type,mime_type,file_size,cloudinary_url,public_id,created_at"));
  }

  if (error) throw error;
  return (data || []).map(parseCloudRow).filter(Boolean);
}

async function deleteCloudMetadataById(id) {
  const { error } = await cloudDB.from("files").delete().eq("id", id).eq("user_id", currentCloudUser.id);
  if (error) throw error;
}

async function deleteCloudMetadataByIds(ids) {
  if (!ids.length) return;
  const { error } = await cloudDB.from("files").delete().in("id", ids).eq("user_id", currentCloudUser.id);
  if (error) throw error;
}

async function syncAuthSession(session) {
  const nextUser = session?.user || null;
  const prevUserId = currentCloudUser?.id || null;
  const nextUserId = nextUser?.id || null;
  currentCloudUser = nextUser;
  authCustomMessage = null;
  updateAuthUI();

  if (!nextUser) {
    loadedCloudUserId = null;
    resetCloudFilesInMemory();
    return;
  }

  if (prevUserId !== nextUserId || loadedCloudUserId !== nextUserId) {
    try {
      await refreshCloudFiles(false);
    } catch (error) {
      showAuthStatus(error.message || "Cloud sync failed.", true);
    }
  }
}

if (authForm) {
  authForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!cloudReady) {
      return showAuthStatus(
        translate(
          "Please set Supabase Publishable Key in config.js first.",
          "আগে config.js ফাইলে Supabase Publishable Key বসাও।"
        ),
        true
      );
    }
    try {
      if (signInButton) signInButton.disabled = true;
      showAuthStatus(translate("Signing in...", "Login হচ্ছে..."));
      const { data, error } = await cloudDB.auth.signInWithPassword({
        email: authEmail.value.trim(),
        password: authPassword.value
      });
      if (error) throw error;
      currentCloudUser = data.user;
      authCustomMessage = null;
      updateAuthUI();
      await refreshCloudFiles(true);
    } catch (error) {
      showAuthStatus(error.message || "Login failed.", true);
    } finally {
      if (signInButton) signInButton.disabled = false;
    }
  });
}

if (signUpButton) {
  signUpButton.addEventListener("click", async () => {
    if (!cloudReady) {
      return showAuthStatus(
        translate(
          "Please set Supabase Publishable Key in config.js first.",
          "আগে config.js ফাইলে Supabase Publishable Key বসাও।"
        ),
        true
      );
    }
    try {
      signUpButton.disabled = true;
      showAuthStatus(translate("Creating account...", "Account তৈরি হচ্ছে..."));
      const { data, error } = await cloudDB.auth.signUp({
        email: authEmail.value.trim(),
        password: authPassword.value
      });
      if (error) throw error;
      if (data.session) {
        currentCloudUser = data.user;
        authCustomMessage = null;
        updateAuthUI();
        await refreshCloudFiles(true);
      } else {
        showAuthStatus(
          translate(
            "Account created. Verify your email if required, then sign in.",
            "Account তৈরি হয়েছে। Email confirmation চাইলে verify করে Login করো।"
          )
        );
      }
    } catch (error) {
      showAuthStatus(error.message || "Account creation failed.", true);
    } finally {
      signUpButton.disabled = false;
    }
  });
}

if (signOutButton) {
  signOutButton.addEventListener("click", async () => {
    try {
      signOutButton.disabled = true;
      const { error } = await cloudDB.auth.signOut();
      if (error) throw error;
      currentCloudUser = null;
      loadedCloudUserId = null;
      authCustomMessage = null;
      updateAuthUI();
      resetCloudFilesInMemory();
    } catch (error) {
      showAuthStatus(error.message || "Logout failed.", true);
    } finally {
      signOutButton.disabled = false;
    }
  });
}

/* =========================================
   06. PICTURE STORAGE (PHASES 1–10)
========================================= */

function updatePhotoCount(phase) {
  const refs = phaseRefs.inputs[phase - 1];
  if (!refs) return;
  const count = phasePhotos[phase - 1].length;
  refs.imageCount.textContent = translate(
    `${count} Pictures Saved`,
    `${formatNum(count)} টি ছবি সংরক্ষিত`
  );
  refs.clearPhotos.disabled = count === 0;
}

function renderPhotosForPhase(phase) {
  const refs = phaseRefs.inputs[phase - 1];
  if (!refs) return;
  const photos = phasePhotos[phase - 1];
  const frag = document.createDocumentFragment();

  photos.forEach((photo, index) => {
    const card = document.createElement("div");
    card.className = "image-card";

    const img = document.createElement("img");
    const thumbUrl = getCloudinaryTransformedUrl(
      photo.cloudinary_url,
      "c_limit,w_420,q_auto,f_auto"
    );
    img.src = thumbUrl;
    img.alt = photo.displayName || photo.name || "Picture";
    img.loading = "lazy";
    img.decoding = "async";
    if (thumbUrl !== photo.cloudinary_url) {
      img.addEventListener("error", () => {
        if (img.src !== photo.cloudinary_url) img.src = photo.cloudinary_url;
      }, { once: true });
    }

    const numBadge = document.createElement("div");
    numBadge.className = "image-number";
    numBadge.textContent = translate(
      `Pic ${index + 1}`,
      `ছবি ${formatNum(index + 1)}`
    );

    const nameDiv = document.createElement("div");
    nameDiv.className = "image-name";
    nameDiv.textContent = photo.displayName || photo.name || "";
    nameDiv.title = nameDiv.textContent;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "remove-image";
    removeBtn.textContent = "×";
    removeBtn.setAttribute("aria-label", `Delete picture ${index + 1}`);
    removeBtn.addEventListener("click", async () => {
      removeBtn.disabled = true;
      try {
        await deleteCloudMetadataById(photo.id);
        phasePhotos[phase - 1] = phasePhotos[phase - 1].filter((item) => item.id !== photo.id);
        renderPhotosForPhase(phase);
        updateNavPills();
        setStatus(
          refs.photoStatus,
          translate("Picture deleted.", "ছবি মুছে ফেলা হয়েছে।")
        );
      } catch (error) {
        removeBtn.disabled = false;
        setStatus(refs.photoStatus, getStorageError(error), true);
      }
    });

    card.append(img, numBadge, nameDiv, removeBtn);
    frag.appendChild(card);
  });

  refs.imagePreview.replaceChildren(frag);
  updatePhotoCount(phase);
}

function renderAllPhotos() {
  for (let p = 1; p <= TOTAL_PHASES; p++) {
    renderPhotosForPhase(p);
  }
}

async function addPhotosToPhase(phase, files) {
  const refs = phaseRefs.inputs[phase - 1];
  const selected = Array.from(files || []);
  if (!selected.length || !refs) return;

  if (!cloudReady || !currentCloudUser) {
    setStatus(
      refs.photoStatus,
      translate(
        "Sign in to Cloud Account first to upload pictures.",
        "ছবি Upload করতে প্রথমে Cloud Account-এ Login করুন।"
      ),
      true
    );
    refs.imageInput.value = "";
    return;
  }

  const existingKeys = new Set(
    phasePhotos[phase - 1].map((p) => `${(p.displayName || p.name || "").toLowerCase()}|${Number(p.file_size || 0)}`)
  );

  const valid = [];
  let invalidCount = 0;
  let duplicateCount = 0;

  for (const file of selected) {
    if (!isSupportedImageFile(file)) {
      invalidCount++;
      continue;
    }
    const key = `${file.name.toLowerCase()}|${file.size}`;
    if (existingKeys.has(key)) {
      duplicateCount++;
      continue;
    }
    existingKeys.add(key);
    valid.push(file);
  }

  if (!valid.length) {
    const parts = [];
    if (invalidCount) parts.push(translate(`${invalidCount} unsupported file(s) skipped.`, `${formatNum(invalidCount)} টি unsupported file বাদ।`));
    if (duplicateCount) parts.push(translate(`${duplicateCount} duplicate file(s) skipped.`, `${formatNum(duplicateCount)} টি duplicate ছবি বাদ।`));
    setStatus(refs.photoStatus, parts.join(" "), invalidCount > 0);
    refs.imageInput.value = "";
    return;
  }

  let doneCount = 0;
  let failCount = 0;
  const uploadedEntries = [];
  const firstErrorRef = { msg: "" };

  refs.imageInput.disabled = true;
  setStatus(
    refs.photoStatus,
    translate(
      `Uploading 0/${valid.length} pictures...`,
      `ছবি Upload হচ্ছে (০/${formatNum(valid.length)})...`
    )
  );

  try {
    await runWithConcurrency(valid, UPLOAD_CONCURRENCY, async (file) => {
      try {
        const uploaded = await uploadToCloudinary(file);
        uploadedEntries.push({ file, kind: "photo", phase, uploaded });
      } catch (err) {
        failCount++;
        if (!firstErrorRef.msg) firstErrorRef.msg = err.message || "Upload failed.";
      } finally {
        doneCount++;
        setStatus(
          refs.photoStatus,
          translate(
            `Uploading ${doneCount}/${valid.length} pictures...`,
            `ছবি Upload হচ্ছে (${formatNum(doneCount)}/${formatNum(valid.length)})...`
          )
        );
      }
    });

    if (uploadedEntries.length) {
      const savedRows = await saveCloudMetadataBatch(uploadedEntries);
      phasePhotos[phase - 1].push(...savedRows);
      renderPhotosForPhase(phase);
      updateNavPills();
    }

    const summary = [];
    if (uploadedEntries.length) {
      summary.push(
        translate(
          `${uploadedEntries.length} picture(s) saved to Phase ${phase}.`,
          `${formatNum(uploadedEntries.length)} টি ছবি Phase ${formatNum(phase)}-এ সংরক্ষিত হয়েছে।`
        )
      );
    }
    if (duplicateCount) {
      summary.push(translate(`${duplicateCount} duplicate skipped.`, `${formatNum(duplicateCount)} duplicate বাদ।`));
    }
    if (invalidCount) {
      summary.push(translate(`${invalidCount} unsupported skipped.`, `${formatNum(invalidCount)} unsupported বাদ।`));
    }
    if (failCount) {
      summary.push(translate(`${failCount} failed (${firstErrorRef.msg}).`, `${formatNum(failCount)} টি ব্যর্থ (${firstErrorRef.msg})।`));
    }
    setStatus(refs.photoStatus, summary.join(" "), failCount > 0 && uploadedEntries.length === 0);
  } catch (error) {
    console.error(error);
    setStatus(refs.photoStatus, error.message || "Picture upload failed.", true);
  } finally {
    refs.imageInput.disabled = false;
    refs.imageInput.value = "";
  }
}

/* =========================================
   07. DOCUMENT STORAGE (SHARED — ALL PHASES)
========================================= */

function updateDocumentCount() {
  const refs = sharedDocRefs;
  if (!refs || !refs.documentCount) return;
  const count = documents.length;
  refs.documentCount.textContent = translate(
    `${count} Shared Document(s) Saved`,
    `${formatNum(count)} টি Shared ডকুমেন্ট সংরক্ষিত`
  );
  refs.clearDocuments.disabled = count === 0;
}

async function downloadDocument(docRecord, button) {
  const url = docRecord.cloudinary_url;
  const filename = docRecord.displayName || docRecord.name || "document";
  button.disabled = true;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error("Download failed");
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  } finally {
    button.disabled = false;
  }
}

function renderDocuments() {
  const refs = sharedDocRefs;
  if (!refs || !refs.documentList) return;
  const frag = document.createDocumentFragment();

  documents.forEach((docRecord) => {
    const card = document.createElement("div");
    card.className = "document-card";

    const info = document.createElement("div");
    info.className = "document-info";

    const icon = document.createElement("div");
    icon.className = "document-icon";
    const ext = getExtension(docRecord.displayName || docRecord.name);
    icon.textContent =
      ext === "pdf" ? "📕" :
      ext === "txt" ? "📝" :
      ext === "xls" || ext === "xlsx" ? "📊" :
      ext === "ppt" || ext === "pptx" ? "📽️" :
      "📄";

    const details = document.createElement("div");
    details.className = "document-details";

    const nameDiv = document.createElement("div");
    nameDiv.className = "document-name";
    nameDiv.textContent = docRecord.displayName || docRecord.name || "Document";

    const sizeDiv = document.createElement("div");
    sizeDiv.className = "document-size";
    sizeDiv.textContent = formatSize(docRecord.file_size ?? docRecord.size ?? 0);

    details.append(nameDiv, sizeDiv);
    info.append(icon, details);

    const actions = document.createElement("div");
    actions.className = "document-actions";

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "document-btn download-btn";
    downloadBtn.textContent = translate("Download", "ডাউনলোড");
    downloadBtn.addEventListener("click", () => downloadDocument(docRecord, downloadBtn));

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "document-btn delete-btn";
    deleteBtn.textContent = translate("Delete", "মুছুন");
    deleteBtn.addEventListener("click", async () => {
      deleteBtn.disabled = true;
      try {
        await deleteCloudMetadataById(docRecord.id);
        documents = documents.filter((item) => item.id !== docRecord.id);
        renderDocuments();
        updateNavPills();
        setStatus(
          refs.documentStatus,
          translate("Document deleted.", "ডকুমেন্ট মুছে ফেলা হয়েছে।")
        );
      } catch (error) {
        deleteBtn.disabled = false;
        setStatus(refs.documentStatus, getStorageError(error), true);
      }
    });

    actions.append(downloadBtn, deleteBtn);
    card.append(info, actions);
    frag.appendChild(card);
  });

  refs.documentList.replaceChildren(frag);
  updateDocumentCount();
}

async function addDocuments(files) {
  const refs = sharedDocRefs;
  const selected = Array.from(files || []);
  if (!selected.length || !refs) return;

  if (!cloudReady || !currentCloudUser) {
    setStatus(
      refs.documentStatus,
      translate(
        "Sign in to Cloud Account first to upload documents.",
        "ডকুমেন্ট Upload করতে প্রথমে Cloud Account-এ Login করুন।"
      ),
      true
    );
    refs.documentInput.value = "";
    return;
  }

  const existingKeys = new Set(
    documents.map((d) => `${(d.displayName || d.name || "").toLowerCase()}|${Number(d.file_size || 0)}`)
  );

  const valid = [];
  let invalidCount = 0;
  let duplicateCount = 0;

  for (const file of selected) {
    if (!ALLOWED_DOC_EXTS.has(getExtension(file.name))) {
      invalidCount++;
      continue;
    }
    const key = `${file.name.toLowerCase()}|${file.size}`;
    if (existingKeys.has(key)) {
      duplicateCount++;
      continue;
    }
    existingKeys.add(key);
    valid.push(file);
  }

  if (!valid.length) {
    const parts = [];
    if (invalidCount) parts.push(translate(`${invalidCount} unsupported file(s) skipped.`, `${formatNum(invalidCount)} টি unsupported file বাদ।`));
    if (duplicateCount) parts.push(translate(`${duplicateCount} duplicate file(s) skipped.`, `${formatNum(duplicateCount)} টি duplicate ডকুমেন্ট বাদ।`));
    setStatus(refs.documentStatus, parts.join(" "), invalidCount > 0);
    refs.documentInput.value = "";
    return;
  }

  let doneCount = 0;
  let failCount = 0;
  const uploadedEntries = [];
  const firstErrorRef = { msg: "" };

  refs.documentInput.disabled = true;
  setStatus(
    refs.documentStatus,
    translate(
      `Uploading 0/${valid.length} documents...`,
      `ডকুমেন্ট Upload হচ্ছে (০/${formatNum(valid.length)})...`
    )
  );

  try {
    await runWithConcurrency(valid, UPLOAD_CONCURRENCY, async (file) => {
      try {
        const uploaded = await uploadToCloudinary(file);
        uploadedEntries.push({ file, kind: "document", phase: 0, uploaded });
      } catch (err) {
        failCount++;
        if (!firstErrorRef.msg) firstErrorRef.msg = err.message || "Upload failed.";
      } finally {
        doneCount++;
        setStatus(
          refs.documentStatus,
          translate(
            `Uploading ${doneCount}/${valid.length} documents...`,
            `ডকুমেন্ট Upload হচ্ছে (${formatNum(doneCount)}/${formatNum(valid.length)})...`
          )
        );
      }
    });

    if (uploadedEntries.length) {
      const savedRows = await saveCloudMetadataBatch(uploadedEntries);
      documents.push(...savedRows);
      renderDocuments();
      updateNavPills();
    }

    const summary = [];
    if (uploadedEntries.length) {
      summary.push(
        translate(
          `${uploadedEntries.length} shared document(s) saved for all phases.`,
          `${formatNum(uploadedEntries.length)} টি ডকুমেন্ট সব Phase-এর জন্য সংরক্ষিত হয়েছে।`
        )
      );
    }
    if (duplicateCount) summary.push(translate(`${duplicateCount} duplicate skipped.`, `${formatNum(duplicateCount)} duplicate বাদ।`));
    if (invalidCount) summary.push(translate(`${invalidCount} unsupported skipped.`, `${formatNum(invalidCount)} unsupported বাদ।`));
    if (failCount) summary.push(translate(`${failCount} failed (${firstErrorRef.msg}).`, `${formatNum(failCount)} টি ব্যর্থ (${firstErrorRef.msg})।`));
    setStatus(refs.documentStatus, summary.join(" "), failCount > 0 && uploadedEntries.length === 0);
  } catch (error) {
    console.error(error);
    setStatus(refs.documentStatus, error.message || "Document upload failed.", true);
  } finally {
    refs.documentInput.disabled = false;
    refs.documentInput.value = "";
  }
}

/* =========================================
   08. AI PROMPT / DIRECTION (SHARED — ALL PHASES)
========================================= */

let promptSaveTimer = null;
let promptRevision = 0;
let promptSaveQueue = Promise.resolve();
let lastSavedPrompt = "";
let lastSaveState = "saved";

function updateCharacterCount() {
  const count = promptInput.value.length;
  characterCount.textContent = translate(
    `${count.toLocaleString("en-US")} Characters`,
    `${count.toLocaleString("bn-BD")} অক্ষর`
  );
  clearPrompt.disabled = count === 0;
}

function updateSaveStatus(state) {
  lastSaveState = state;
  saveStatus.classList.remove("saving", "error");
  if (state === "saving") {
    saveStatus.textContent = translate("● Saving...", "● সংরক্ষণ হচ্ছে...");
    saveStatus.classList.add("saving");
  } else if (state === "saved") {
    saveStatus.textContent = translate("● Saved", "● সংরক্ষিত");
  } else {
    saveStatus.textContent = translate("● Save Failed", "● সংরক্ষণ ব্যর্থ");
    saveStatus.classList.add("error");
  }
}

function savePrompt(force = false) {
  const value = promptInput.value;
  if (!force && value === lastSavedPrompt) {
    updateSaveStatus("saved");
    return promptSaveQueue;
  }

  const revision = ++promptRevision;
  updateSaveStatus("saving");

  promptSaveQueue = promptSaveQueue
    .catch(() => {})
    .then(() => saveSetting(PROMPT_STORAGE_KEY, value))
    .then(() => {
      lastSavedPrompt = value;
      if (revision === promptRevision) {
        updateSaveStatus("saved");
        setStatus(
          promptStatus,
          translate(
            "Your prompt is saved automatically.",
            "আপনার Prompt স্বয়ংক্রিয়ভাবে সংরক্ষিত হয়েছে।"
          )
        );
      }
    })
    .catch((error) => {
      console.error("Prompt saving failed:", error);
      if (revision === promptRevision) {
        updateSaveStatus("error");
        setStatus(promptStatus, getStorageError(error), true);
      }
    });

  return promptSaveQueue;
}

promptInput.addEventListener("input", () => {
  updateCharacterCount();
  updateGenerateQueueHint();
  updateSaveStatus("saving");
  clearTimeout(promptSaveTimer);
  promptSaveTimer = setTimeout(() => savePrompt(false), 500);
});

promptInput.addEventListener("blur", () => {
  clearTimeout(promptSaveTimer);
  savePrompt(false);
});

clearPrompt.addEventListener("click", async () => {
  if (!promptInput.value) return;
  const confirmed = confirm(
    translate(
      "Clear and delete your saved prompt?",
      "আপনার সংরক্ষিত Prompt মুছে ফেলতে চান?"
    )
  );
  if (!confirmed) return;
  clearTimeout(promptSaveTimer);
  promptInput.value = "";
  updateCharacterCount();
  updateGenerateQueueHint();
  await savePrompt(true);
  setStatus(promptStatus, translate("Prompt cleared.", "Prompt মুছে ফেলা হয়েছে।"));
});

async function loadPrompt() {
  const saved = await getSetting(PROMPT_STORAGE_KEY, "");
  promptInput.value = typeof saved === "string" ? saved : "";
  lastSavedPrompt = promptInput.value;
  updateCharacterCount();
  updateSaveStatus("saved");
  updateGenerateQueueHint();
}

/* =========================================
   09. WIRE INPUT & DRAG-DROP EVENTS (1–10)
========================================= */

function setupDropZone(zone, callback) {
  if (!zone) return;
  zone.addEventListener("dragover", (event) => {
    event.preventDefault();
    zone.classList.add("drag-over");
  });
  zone.addEventListener("dragleave", (event) => {
    if (!zone.contains(event.relatedTarget)) {
      zone.classList.remove("drag-over");
    }
  });
  zone.addEventListener("drop", (event) => {
    event.preventDefault();
    zone.classList.remove("drag-over");
    callback(event.dataTransfer.files);
  });
}

for (let p = 1; p <= TOTAL_PHASES; p++) {
  const refs = phaseRefs.inputs[p - 1];
  refs.imageInput.addEventListener("change", () => addPhotosToPhase(p, refs.imageInput.files));
  setupDropZone(refs.imageDropZone, (files) => addPhotosToPhase(p, files));

  refs.clearPhotos.addEventListener("click", async () => {
    const current = phasePhotos[p - 1];
    if (!current.length) return;
    const confirmed = confirm(
      translate(
        `Delete all saved pictures in Phase ${p}?`,
        `Phase ${formatNum(p)}-এর সব ছবি মুছে ফেলতে চান?`
      )
    );
    if (!confirmed) return;
    refs.clearPhotos.disabled = true;
    try {
      await deleteCloudMetadataByIds(current.map((item) => item.id));
      phasePhotos[p - 1] = [];
      renderPhotosForPhase(p);
      updateNavPills();
      setStatus(
        refs.photoStatus,
        translate(
          `All pictures in Phase ${p} deleted.`,
          `Phase ${formatNum(p)}-এর সব ছবি মুছে ফেলা হয়েছে।`
        )
      );
    } catch (error) {
      refs.clearPhotos.disabled = false;
      setStatus(refs.photoStatus, getStorageError(error), true);
    }
  });
}

// Shared Document Storage events (applies to all phases 1–10)
sharedDocRefs.documentInput.addEventListener("change", () => addDocuments(sharedDocRefs.documentInput.files));
setupDropZone(sharedDocRefs.documentDropZone, addDocuments);

sharedDocRefs.clearDocuments.addEventListener("click", async () => {
  if (!documents.length) return;
  const confirmed = confirm(
    translate(
      "Delete all saved documents?",
      "সব সংরক্ষিত ডকুমেন্ট মুছে ফেলতে চান?"
    )
  );
  if (!confirmed) return;
  sharedDocRefs.clearDocuments.disabled = true;
  try {
    await deleteCloudMetadataByIds(documents.map((d) => d.id));
    documents = [];
    renderDocuments();
    updateNavPills();
    setStatus(
      sharedDocRefs.documentStatus,
      translate("All documents deleted.", "সব ডকুমেন্ট মুছে ফেলা হয়েছে।")
    );
  } catch (error) {
    sharedDocRefs.clearDocuments.disabled = false;
    setStatus(sharedDocRefs.documentStatus, getStorageError(error), true);
  }
});

function updateAllCounts() {
  for (let p = 1; p <= TOTAL_PHASES; p++) updatePhotoCount(p);
  updateDocumentCount();
  updateCharacterCount();
}

/* =========================================
   10. OUTPUT RENDERING (ALWAYS SHOW 1–10)
========================================= */

function createOutputField(labelText, value, copyable = true) {
  const row = document.createElement("div");
  row.className = "output-field";

  const label = document.createElement("label");
  label.textContent = labelText;

  const controlRow = document.createElement("div");
  controlRow.className = "output-control-row";

  const input = document.createElement("input");
  input.className = "output-value";
  input.type = "text";
  input.readOnly = true;
  input.value = safeString(value);
  input.placeholder = translate(
    "OpenRouter AI output will appear here...",
    "OpenRouter AI-এর ফলাফল এখানে আসবে..."
  );
  input.title = input.value;
  controlRow.appendChild(input);

  if (copyable) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "field-copy-btn";
    button.textContent = "Copy";
    button.disabled = !input.value.trim();
    button.addEventListener("click", () => {
      copyTextWithFallback(input.value, button, "Copied", "Copy");
    });
    controlRow.appendChild(button);
  }

  row.append(label, controlRow);
  return row;
}

function createArrayFields(title, values, maxCount) {
  const wrapper = document.createElement("div");
  wrapper.className = "output-array-row";

  const heading = document.createElement("h3");
  heading.className = "output-subheading";
  heading.textContent = title;
  wrapper.appendChild(heading);

  const list = Array.isArray(values) ? values.slice(0, maxCount) : [];
  if (!list.length) list.push("");
  list.forEach((val, idx) => {
    wrapper.appendChild(createOutputField(`${title} ${idx + 1}`, val, true));
  });
  return wrapper;
}

function setOutputPhaseBadge(phase, state, labelText) {
  const refs = phaseRefs.outputs[phase - 1];
  if (!refs) return;
  refs.badge.classList.remove("generating", "done", "error");
  if (state === "generating") refs.badge.classList.add("generating");
  else if (state === "done") refs.badge.classList.add("done");
  else if (state === "error") refs.badge.classList.add("error");
  refs.badge.textContent = labelText;
}

function setOutputPhaseStatus(phase, message, isError = false) {
  const refs = phaseRefs.outputs[phase - 1];
  if (!refs) return;
  phaseRunStates[phase - 1].message = message || "";
  phaseRunStates[phase - 1].isError = Boolean(isError);
  refs.phaseStatus.textContent = message || "";
  refs.phaseStatus.classList.toggle("is-error", Boolean(isError));
}

function renderOutputPhase(phase, data) {
  const refs = phaseRefs.outputs[phase - 1];
  if (!refs) return;

  phaseOutputs[phase - 1] = data || null;
  const safeData = data || {
    area: "",
    listingName: "",
    businessSince: "",
    address: "",
    categories: [],
    phoneNumber: "",
    services: [],
    facilities: [],
    paymentMethods: "",
    openingHours: ""
  };

  const frag = document.createDocumentFragment();
  frag.append(
    createOutputField("1. Area", safeData.area, true),
    createOutputField("2. Listing Name", safeData.listingName, true),
    createOutputField("3. In Business Since", safeData.businessSince, true),
    createOutputField("4. Address", safeData.address, true),
    createArrayFields("5. Categories", safeData.categories, 5),
    createOutputField("6. Phone Number", safeData.phoneNumber, true),
    createArrayFields("7. Services", safeData.services, 7),
    createArrayFields("8. Facilities", safeData.facilities, 7),
    createOutputField("9. Payment Methods", safeData.paymentMethods, true),
    createOutputField("10. Open and Close Time", safeData.openingHours, false)
  );

  refs.outputFields.replaceChildren(frag);
  const hasData = Boolean(data);
  refs.copyAllBtn.disabled = !hasData;
  refs.clearOutputBtn.disabled = !hasData;
  if (!hasData) {
    refs.copyStatus.textContent = "";
  }
}

function updateAllOutputLanguage() {
  for (let p = 1; p <= TOTAL_PHASES; p++) {
    renderOutputPhase(p, phaseOutputs[p - 1]);
    const st = phaseRunStates[p - 1];
    const badgeLabel =
      st.state === "generating" ? translate("Generating...", "তৈরি হচ্ছে...") :
      st.state === "done" ? translate("Done", "সম্পন্ন") :
      st.state === "error" ? translate("Error", "সমস্যা") :
      st.state === "skipped" ? translate("Empty", "খালি") :
      translate("Ready", "প্রস্তুত");
    setOutputPhaseBadge(p, st.state, badgeLabel);
  }
}

function getCopyAllText(data) {
  return [
    "Area: " + safeString(data.area),
    "Listing Name: " + safeString(data.listingName),
    "In Business Since: " + safeString(data.businessSince),
    "Address: " + safeString(data.address),
    "Categories: " + safeString(data.categories),
    "Phone Number: " + safeString(data.phoneNumber),
    "Services: " + safeString(data.services),
    "Facilities: " + safeString(data.facilities),
    "Payment Methods: " + safeString(data.paymentMethods)
  ].join("\n");
}

function persistOutputs() {
  if (!db) return Promise.resolve();
  return saveSetting(OUTPUT_STORAGE_KEY, phaseOutputs).catch((err) => {
    console.warn("Could not save outputs:", err);
  });
}

async function loadSavedOutputs() {
  if (!db) return;
  const saved = await getSetting(OUTPUT_STORAGE_KEY, null);
  if (!Array.isArray(saved)) return;
  for (let i = 0; i < TOTAL_PHASES; i++) {
    if (saved[i] && typeof saved[i] === "object") {
      phaseRunStates[i].state = "done";
      renderOutputPhase(i + 1, saved[i]);
      setOutputPhaseBadge(i + 1, "done", translate("Done", "সম্পন্ন"));
    }
  }
  updateNavPills();
}

// Wire Copy All + Clear on all 10 Output Phases
for (let p = 1; p <= TOTAL_PHASES; p++) {
  const refs = phaseRefs.outputs[p - 1];
  renderOutputPhase(p, null);

  refs.copyAllBtn.addEventListener("click", async () => {
    const data = phaseOutputs[p - 1];
    if (!data) return;
    const ok = await copyTextWithFallback(
      getCopyAllText(data),
      refs.copyAllBtn,
      "Copied!",
      "Copy All (1–9)"
    );
    refs.copyStatus.classList.toggle("is-error", !ok);
    refs.copyStatus.textContent = ok
      ? translate("Fields 1–9 copied!", "১–৯ নম্বর Copy হয়েছে!")
      : translate("Copy failed. Check clipboard permission.", "Copy ব্যর্থ। Clipboard permission check করুন।");
    if (ok) {
      setTimeout(() => {
        if (refs.copyStatus.textContent.includes("Copy") || refs.copyStatus.textContent.includes("copied")) {
          refs.copyStatus.textContent = "";
        }
      }, 2200);
    }
  });

  refs.clearOutputBtn.addEventListener("click", () => {
    phaseRunStates[p - 1] = { state: "ready", message: "", isError: false };
    renderOutputPhase(p, null);
    setOutputPhaseBadge(p, "ready", translate("Ready", "প্রস্তুত"));
    setOutputPhaseStatus(p, "");
    updateNavPills();
    persistOutputs();
  });
}

/* =========================================
   11. OPENROUTER AI GENERATION (SINGLE BTN)
========================================= */

function setAIStatus(message, isError = false) {
  aiStatus.textContent = message;
  aiStatus.style.color = isError ? "var(--error)" : "var(--accent)";
}

async function ensureBlobUploader() {
  if (!blobUploader) {
    const mod = await import("https://esm.sh/@vercel/blob@2.0.0/client");
    blobUploader = mod.upload;
  }
  return blobUploader;
}

async function getCloudAccessToken() {
  if (!cloudDB) {
    throw new Error(
      translate(
        "Cloud Account is not configured. Check config.js.",
        "Cloud Account configure করা নেই। config.js চেক করুন।"
      )
    );
  }
  const { data, error } = await cloudDB.auth.getSession();
  const token = data?.session?.access_token;
  if (error || !token) {
    throw new Error(
      translate(
        "Please sign in to Cloud Account first.",
        "প্রথমে Cloud Account-এ Login করুন।"
      )
    );
  }
  return token;
}

async function uploadTempToVercelBlob(blob, name, mimeType) {
  const uploader = await ensureBlobUploader();
  const accessToken = await getCloudAccessToken();
  const safeName = String(name || "file").replace(/[^a-zA-Z0-9._-]/g, "_");
  const pathname = `openrouter-input/${Date.now()}-${Math.random().toString(36).slice(2)}-${safeName}`;
  const contentType = mimeType || blob.type || "application/octet-stream";
  const result = await uploader(pathname, blob, {
    access: "public",
    handleUploadUrl: "/api/upload",
    contentType,
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });
  return { url: result.url, mimeType: contentType, name: String(name || "file") };
}

async function optimizeImageBlobForAI(blob, mimeType) {
  if (!blob || !mimeType.startsWith("image/") || blob.size <= IMAGE_COMPRESS_THRESHOLD) {
    return { blob, mimeType };
  }
  try {
    const bitmap = await createImageBitmap(blob);
    const maxSide = Math.max(bitmap.width, bitmap.height);
    const scale = maxSide > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / maxSide : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    const optimized = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (optimized && optimized.size < blob.size) {
      return { blob: optimized, mimeType: "image/jpeg" };
    }
  } catch (err) {
    console.warn("Image optimization skipped:", err);
  }
  return { blob, mimeType };
}

async function extractPptxText(file) {
  await loadExternalScript("jszip");
  const zip = await window.JSZip.loadAsync(file);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/)?.[1] || 0);
      const nb = Number(b.match(/slide(\d+)\.xml/)?.[1] || 0);
      return na - nb;
    });
  const chunks = [];
  const parser = new DOMParser();
  for (const name of slideFiles) {
    const xml = await zip.files[name].async("text");
    const doc = parser.parseFromString(xml, "application/xml");
    const words = Array.from(doc.getElementsByTagName("a:t")).map((n) => n.textContent || "");
    if (words.length) chunks.push(words.join(" "));
  }
  return chunks.join("\n");
}

async function extractDocumentText(file) {
  const ext = getExtension(file.name);
  if (ext === "txt") return await file.text();
  if (ext === "docx") {
    await loadExternalScript("mammoth");
    const result = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return result.value || "";
  }
  if (ext === "xlsx" || ext === "xls") {
    await loadExternalScript("xlsx");
    const workbook = window.XLSX.read(await file.arrayBuffer(), { type: "array" });
    return workbook.SheetNames.map((sheetName) => {
      return "Sheet: " + sheetName + "\n" + window.XLSX.utils.sheet_to_csv(workbook.Sheets[sheetName]);
    }).join("\n\n");
  }
  if (ext === "pptx") {
    return await extractPptxText(file);
  }
  if (ext === "pdf") {
    return null; // Send PDF bytes via Blob to OpenRouter
  }
  if (ext === "doc" || ext === "ppt") {
    throw new Error(
      `${file.name}: ${translate(
        "Legacy DOC/PPT format is not directly readable. Upload DOCX/PPTX or PDF.",
        "পুরোনো DOC/PPT format সরাসরি পড়া যাচ্ছে না। DOCX/PPTX বা PDF করে Upload করুন।"
      )}`
    );
  }
  throw new Error(
    `${file.name}: ${translate("Unsupported file format.", "এই ফাইলের format supported নয়।")}`
  );
}

async function prepareSharedDocumentParts(onSubProgress) {
  const sharedDocParts = [];
  for (let i = 0; i < documents.length; i++) {
    const record = documents[i];
    const name = record.displayName || record.name || `document-${i + 1}`;
    onSubProgress?.(
      translate(
        `Reading shared document ${i + 1}/${documents.length}: ${name}`,
        `Shared ডকুমেন্ট পড়া হচ্ছে (${formatNum(i + 1)}/${formatNum(documents.length)}): ${name}`
      )
    );

    const sourceBlob = record.blob || await fetch(record.cloudinary_url).then((res) => {
      if (!res.ok) throw new Error(`Could not read document: ${name}`);
      return res.blob();
    });
    const file = new File([sourceBlob], name, {
      type: record.mime_type || sourceBlob.type || "application/octet-stream"
    });
    const extracted = await extractDocumentText(file);

    if (extracted !== null) {
      if (!extracted.trim()) continue;
      const textPayload = `\nDOCUMENT: ${file.name}\n${extracted}`;
      const textBytes = new Blob([textPayload], { type: "text/plain" });
      if (textBytes.size > LARGE_TEXT_THRESHOLD) {
        const uploaded = await uploadTempToVercelBlob(textBytes, `${file.name}.txt`, "text/plain");
        sharedDocParts.push({ cloudFile: { ...uploaded, name: file.name } });
      } else {
        sharedDocParts.push({ text: textPayload });
      }
    } else {
      const uploaded = await uploadTempToVercelBlob(file, file.name, "application/pdf");
      sharedDocParts.push({ cloudFile: uploaded });
    }
  }
  return sharedDocParts;
}

async function prepareSharedInstructionPart(globalPromptText, hasAnyPhotos) {
  const basePrompt = globalPromptText || "Extract the recommended business listing information from all supplied pictures and documents.";
  const promptNote = hasAnyPhotos
    ? "The supplied pictures belong specifically to this phase. Shared documents and user instructions apply globally across all phases (1–10); combine relevant details from the shared documents and instructions with this phase's pictures (if shared documents cover multiple listings, match only the details relevant to this phase's pictures)."
    : "Extract the recommended business listing information from all supplied shared documents and user instructions.";

  const blob = new Blob([basePrompt], { type: "text/plain" });
  if (blob.size > LARGE_TEXT_THRESHOLD) {
    const uploadedPrompt = await uploadTempToVercelBlob(blob, "shared-instructions.txt", "text/plain");
    return {
      isLarge: true,
      note: promptNote,
      cloudPart: { cloudFile: { ...uploadedPrompt, name: "User Instructions" } }
    };
  }
  return { isLarge: false, note: promptNote, text: basePrompt };
}

async function buildPartsForPhase(phase, sharedDocParts, sharedInstruction, onSubProgress) {
  const parts = [];
  const photos = phasePhotos[phase - 1];

  // 1) Pictures belonging specifically to this Input Phase (1..10)
  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    const name = photo.displayName || photo.name || `picture-${i + 1}`;
    onSubProgress?.(
      translate(
        `Preparing picture ${i + 1}/${photos.length}...`,
        `ছবি প্রস্তুত (${formatNum(i + 1)}/${formatNum(photos.length)})...`
      )
    );

    if (isDirectCloudinaryImageUrl(photo.cloudinary_url)) {
      const optimizedUrl = getCloudinaryTransformedUrl(
        photo.cloudinary_url,
        "c_limit,w_1600,q_85,f_jpg"
      );
      parts.push({
        cloudFile: {
          url: optimizedUrl,
          mimeType: "image/jpeg",
          name
        }
      });
    } else {
      const sourceBlob = photo.blob || await fetch(photo.cloudinary_url).then((res) => {
        if (!res.ok) throw new Error(`Could not read picture: ${name}`);
        return res.blob();
      });
      const mime = photo.mime_type || sourceBlob.type || "image/jpeg";
      const prepared = await optimizeImageBlobForAI(sourceBlob, mime);
      const uploaded = await uploadTempToVercelBlob(prepared.blob, name, prepared.mimeType);
      parts.push({ cloudFile: uploaded });
    }
  }

  // 2) Shared Document Storage parts (applied to EVERY active phase 1..10)
  if (sharedDocParts.length) {
    parts.push(...sharedDocParts);
  }

  // 3) Shared AI Prompt / Direction (applied to EVERY active phase 1..10)
  const schemaReminder = 'Return strictly valid JSON with keys: area, listingName, businessSince, address, categories (3 to 5 recommended strings if evidence supports them), phoneNumber, services (up to 7 strings), facilities (up to 7 strings), paymentMethods, openingHours. Leave missing values empty ("") or [].';
  if (sharedInstruction.isLarge) {
    parts.push(sharedInstruction.cloudPart);
    parts.push({ text: `Phase ${phase} extraction.\n${sharedInstruction.note}\n\n${schemaReminder}` });
  } else {
    parts.push({
      text: `Phase ${phase} extraction.\n${sharedInstruction.note}\nUser instructions:\n${sharedInstruction.text}\n\n${schemaReminder}`
    });
  }

  return parts;
}

generateOutputButton.addEventListener("click", async () => {
  if (isGeneratingAI) return;

  if (!cloudReady || !currentCloudUser) {
    setAIStatus(
      translate(
        "Sign in to Cloud Account first to generate with AI.",
        "AI দিয়ে Generate করতে প্রথমে Cloud Account-এ Login করুন।"
      ),
      true
    );
    return;
  }

  const userPrompt = promptInput.value.trim();
  const phasesWithPhotos = getActivePhotoPhases();
  const hasAnyFiles = documents.length > 0 || phasesWithPhotos.length > 0;

  if (!hasAnyFiles && !userPrompt) {
    setAIStatus(
      translate(
        "Add at least one picture, document, or prompt first.",
        "আগে অন্তত একটি Picture, Document অথবা Prompt যোগ করুন।"
      ),
      true
    );
    return;
  }

  // 1-to-1 generation: every Input Phase with pictures generates its matching Output Phase.
  // Fallback: if NO input phase has pictures, generate Output Phase 1 from shared Docs/Prompt.
  const activePhases = phasesWithPhotos.length > 0 ? phasesWithPhotos : [1];
  const activeSet = new Set(activePhases);

  for (let p = 1; p <= TOTAL_PHASES; p++) {
    if (!activeSet.has(p) && !phaseOutputs[p - 1]) {
      phaseRunStates[p - 1].state = "skipped";
      setOutputPhaseBadge(p, "skipped", translate("Empty", "খালি"));
      setOutputPhaseStatus(p, "");
    }
  }

  isGeneratingAI = true;
  generateOutputButton.disabled = true;
  generateOutputButton.textContent = translate("Generating...", "তৈরি হচ্ছে...");

  let completed = 0;
  let succeeded = 0;
  let failed = 0;

  try {
    // Prepare shared Document Storage and shared Prompt ONCE for all active phases
    let sharedDocParts = [];
    let sharedInstruction = null;

    if (documents.length > 0) {
      setAIStatus(
        translate(
          `Preparing ${documents.length} shared document(s) for ${activePhases.length} phase(s)...`,
          `${formatNum(activePhases.length)} টি Phase-এর জন্য ${formatNum(documents.length)} টি Shared ডকুমেন্ট প্রস্তুত হচ্ছে...`
        )
      );
      sharedDocParts = await prepareSharedDocumentParts((msg) => setAIStatus(msg));
    }

    sharedInstruction = await prepareSharedInstructionPart(userPrompt, phasesWithPhotos.length > 0);

    // Scroll to Output (1–10) section and jump horizontally to the first active Output card
    if (outputSection) {
      outputSection.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    const firstOutputCard = phaseRefs.outputs[activePhases[0] - 1]?.card;
    if (firstOutputCard) {
      scrollToCardInViewport(outputViewport, firstOutputCard);
    }

    setAIStatus(
      translate(
        `Running OpenRouter AI for phase(s): ${activePhases.join(", ")}...`,
        `OpenRouter AI চলছে Phase: ${activePhases.map(formatNum).join(", ")}...`
      )
    );

    const accessToken = await getCloudAccessToken();

    await runWithConcurrency(activePhases, AI_PHASE_CONCURRENCY, async (phase) => {
      phaseRunStates[phase - 1].state = "generating";
      setOutputPhaseBadge(phase, "generating", translate("Generating...", "তৈরি হচ্ছে..."));
      setOutputPhaseStatus(
        phase,
        translate("Preparing inputs...", "ইনপুট প্রস্তুত হচ্ছে...")
      );

      try {
        const parts = await buildPartsForPhase(phase, sharedDocParts, sharedInstruction, (msg) => {
          setOutputPhaseStatus(phase, msg);
        });

        setOutputPhaseStatus(
          phase,
          translate("Analyzing with OpenRouter AI...", "OpenRouter AI বিশ্লেষণ করছে...")
        );

        const response = await fetch("/api/generate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${accessToken}`
          },
          body: JSON.stringify({ parts, phase })
        });

        const rawText = await response.text();
        let result = null;
        try {
          result = rawText ? JSON.parse(rawText) : {};
        } catch {
          throw new Error(`Server error (${response.status}): ${rawText.slice(0, 140) || "Invalid response."}`);
        }
        if (!response.ok) {
          throw new Error(result?.error || `OpenRouter request failed (${response.status}).`);
        }

        phaseRunStates[phase - 1].state = "done";
        renderOutputPhase(phase, result.data);
        setOutputPhaseBadge(phase, "done", translate("Done", "সম্পন্ন"));
        setOutputPhaseStatus(
          phase,
          translate("Generated successfully.", "সফলভাবে তৈরি হয়েছে।")
        );
        succeeded++;
      } catch (error) {
        console.error(`Phase ${phase} AI error:`, error);
        phaseRunStates[phase - 1].state = "error";
        setOutputPhaseBadge(phase, "error", translate("Error", "সমস্যা"));
        setOutputPhaseStatus(
          phase,
          error.message || translate("Generation failed.", "Output তৈরি করা যায়নি।"),
          true
        );
        failed++;
      } finally {
        completed++;
        updateNavPills();
        setAIStatus(
          translate(
            `Progress: ${completed}/${activePhases.length} phase(s) finished (${succeeded} done${failed ? `, ${failed} failed` : ""}).`,
            `অগ্রগতি: ${formatNum(completed)}/${formatNum(activePhases.length)} Phase সম্পন্ন (${formatNum(succeeded)} সফল${failed ? `, ${formatNum(failed)} ব্যর্থ` : ""})।`
          ),
          failed > 0 && succeeded === 0
        );
      }
    });

    await persistOutputs();

    if (failed === 0) {
      setAIStatus(
        translate(
          `Done! Generated Output Phase(s): ${activePhases.join(", ")}.`,
          `সম্পন্ন! তৈরি হয়েছে Output Phase: ${activePhases.map(formatNum).join(", ")}।`
        )
      );
    } else {
      setAIStatus(
        translate(
          `Finished: ${succeeded} succeeded, ${failed} failed. Check highlighted output phases.`,
          `শেষ হয়েছে: ${formatNum(succeeded)} সফল, ${formatNum(failed)} ব্যর্থ। লাল চিহ্নিত Phase দেখুন।`
        ),
        succeeded === 0
      );
    }
  } catch (prepError) {
    console.error("Shared input preparation error:", prepError);
    setAIStatus(
      prepError.message || translate("Could not prepare shared documents or prompt.", "Shared ডকুমেন্ট বা Prompt প্রস্তুত করা যায়নি।"),
      true
    );
  } finally {
    isGeneratingAI = false;
    generateOutputButton.disabled = false;
    generateOutputButton.textContent = "✨ Generate with OpenRouter AI";
  }
});

/* =========================================
   12. INITIALIZE WEBSITE
========================================= */

async function initializeWebsite() {
  updateTheme();
  updateStaticTranslations();
  updateAuthUI();
  updateAllCounts();
  updateNavPills();

  try {
    await openDatabase();
    await Promise.all([loadPrompt(), loadSavedOutputs()]);
  } catch (error) {
    console.error("Initialization error:", error);
    updateSaveStatus("error");
    setStatus(promptStatus, getStorageError(error), true);
  }

  if (cloudReady) {
    let initialHandled = false;
    cloudDB.auth.onAuthStateChange((_event, session) => {
      initialHandled = true;
      setTimeout(() => syncAuthSession(session), 0);
    });
    cloudDB.auth.getSession().then(({ data }) => {
      if (!initialHandled) {
        syncAuthSession(data.session);
      }
    });
  }
}

initializeWebsite();
