#!/usr/bin/env node
/**
 * Funko 404 Leak & Stock Autonomous Scanner (GitHub Actions / Node.js 20+)
 * Zero external dependencies — uses native fetch, FormData, Blob, zlib, fs.
 *
 * Sources:
 *  - Funko.com SFCC Product-Variation + csitemap_product.xml (range 91000..103000)
 *  - 5 verified server-accessible strict exact-barcode EAN/UPC databases:
 *      1. Palletfly (US wholesale JSON)
 *      2. Heo (EU #1 B2B distributor — English names, exact ETA, high-res x_fk photos)
 *      3. Elbenwald (DE Shopify — 10-digit UPC prefix JSON + B2B created date)
 *      4. KnihyDobrovsky (CZ bookstore — strict Funko GS1 gtin13 + exact ETA)
 *      5. IBS + Algolia (IT catalog — dynamic 1h key, strict Funko GS1 EAN-13)
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import dns from "node:dns";
import net from "node:net";

// Fix classic Node 22 + GitHub Actions Azure IPv6 blackhole on api.telegram.org (AggregateError ETIMEDOUT)
dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

// ===================== CONFIGURATION =====================
const FUNKO_ORIGIN = "https://funko.com";
const SITE_PATH = process.env.FUNKO_SITE_PATH || "Sites-FunkoUS-Site/en_US";
const RANGE_START = Number(process.env.RANGE_START || 91000);
const RANGE_END = Number(process.env.RANGE_END || 103000);
const WORKER_COUNT = Math.min(8, Math.max(1, Number(process.env.WORKER_COUNT || 6)));
const BASE_STAGGER_SEC = Math.max(0.1, Number(process.env.BASE_STAGGER_SEC || 0.18));
const MAX_RUNTIME_MIN = Math.max(5, Number(process.env.MAX_RUNTIME_MIN || 110));
const MAX_INDIVIDUAL_ALERTS = Math.max(5, Number(process.env.MAX_INDIVIDUAL_ALERTS || 60));

const SKIP_EAN = String(process.env.SKIP_EAN || "").toLowerCase() === "true";
const TEST_TELEGRAM_ONLY = String(process.env.TEST_TELEGRAM_ONLY || "").toLowerCase() === "true";
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";

const TG_BOT_TOKEN = (process.env.TG_BOT_TOKEN || "").trim();
const TG_CHAT_ID = (process.env.TG_CHAT_ID || "").trim();
const SUBSCRIBERS_API_URL = (process.env.SUBSCRIBERS_API_URL || "").trim();
const WORKER_API_SECRET = (process.env.WORKER_API_SECRET || "").trim();

const DATA_DIR = path.resolve(process.env.DATA_DIR || "data");
const STATE_FILE_GZ = path.join(DATA_DIR, "state.json.gz");
const SUMMARY_FILE = path.join(DATA_DIR, "latest-summary.json");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
const EXTENSION_IMPORT_FILE = path.join(DATA_DIR, "import-from-extension.json");

const RUN_STARTED_AT = Date.now();
const DEADLINE_MS = RUN_STARTED_AT + MAX_RUNTIME_MIN * 60 * 1000;

// ===================== HELPERS =====================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function htmlToPlainText(html) {
  if (!html) return "";
  const stripped = String(html)
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(stripped)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normCleanText(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function normalizeImgUrl(u) {
  if (!u) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  return FUNKO_ORIGIN + (u.startsWith("/") ? "" : "/") + u;
}

function formatKztTime(date = new Date()) {
  // Kazakhstan unified time is UTC+5 year-round (since March 2024)
  const kzt = new Date(date.getTime() + 5 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(kzt.getUTCDate())}.${pad(kzt.getUTCMonth() + 1)}.${kzt.getUTCFullYear()} ${pad(kzt.getUTCHours())}:${pad(kzt.getUTCMinutes())} KZT`;
}

// GS1 Barcode math (5-digit 889698 + 6-digit 100000+ prefix 199014)
function calcUPC(sku) {
  const s = String(sku);
  let base = "";
  if (/^\d{5}$/.test(s)) {
    base = "889698" + s;
  } else if (/^1\d{5}$/.test(s)) {
    base = "199014" + s.slice(1);
  } else {
    return "";
  }
  let odd = 0;
  let even = 0;
  for (let i = 0; i < base.length; i++) {
    if (i % 2 === 0) odd += Number(base[i]);
    else even += Number(base[i]);
  }
  return base + ((10 - ((odd * 3 + even) % 10)) % 10);
}

function calcEAN13(sku) {
  const u = calcUPC(sku);
  return u ? "0" + u : "";
}

function normalizeBarcodeToUpc12(code) {
  const raw = String(code || "").replace(/\D/g, "");
  if (raw.length === 13 && raw.startsWith("0")) return raw.slice(1);
  if (raw.length === 12) return raw;
  return "";
}

function upcToFunkoSku(code) {
  const u = normalizeBarcodeToUpc12(code);
  if (/^889698\d{6}$/.test(u)) return Number(u.slice(6, 11));
  if (/^199014\d{6}$/.test(u)) return 100000 + Number(u.slice(6, 11));
  return null;
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 15000) {
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs)
  });
}

// ===================== CLASSIFICATION & DIFF =====================
function isDb404Kind(kind) {
  return kind === "404_leak_photo" || kind === "404_extra_data" || kind === "404_plain" || kind === "went_live";
}

function hasMoreThanJustSeries(r) {
  return Boolean(
    (r.name && String(r.name).trim()) ||
      (r.eanDecoded && r.eanName && String(r.eanName).trim()) ||
      (r.boxNumber && String(r.boxNumber).trim()) ||
      (r.eanBoxNumber && String(r.eanBoxNumber).trim()) ||
      (r.license && String(r.license).trim()) ||
      (r.sublicense && String(r.sublicense).trim()) ||
      (r.fandom && String(r.fandom).trim()) ||
      (r.category && String(r.category).trim()) ||
      (r.description && String(r.description).trim()) ||
      (r.exclusivity && String(r.exclusivity).trim()) ||
      (r.retailerName && String(r.retailerName).trim()) ||
      (r.flag && String(r.flag).trim()) ||
      (r.dropInfo && String(r.dropInfo).trim()) ||
      (r.preSaleDate && String(r.preSaleDate).trim()) ||
      (r.shipDateMsg && String(r.shipDateMsg).trim()) ||
      r.isLimited ||
      r.isChase ||
      r.hasOctane5 ||
      r.eanImageUrl
  );
}

function normalizeRecordKind(r) {
  if (!r || r.kind === "already_live" || r.kind === "uncreated_404") return r;
  if (r.wentLiveFrom404) {
    r.kind = "went_live";
  } else if (r.hasPhotos) {
    r.kind = "404_leak_photo";
  } else if (hasMoreThanJustSeries(r)) {
    r.kind = "404_extra_data";
  } else {
    r.kind = "404_plain";
  }
  return r;
}

function detectRecordUpdates(prev, next) {
  if (!prev || prev.kind === "already_live") return [];
  const diffs = [];
  const fromHtml = Boolean(prev.seededFromHtml);

  if (prev.kind === "uncreated_404" && isDb404Kind(next.kind)) {
    diffs.push({
      field: "Статус",
      summary: "Появилась в базе Funko (была HTTP 500)"
    });
    return diffs;
  }

  if (!prev.online && next.online) {
    diffs.push({
      field: "Публикация",
      summary: "Вышла в открытую продажу на сайте"
    });
  }

  const prevPhotos = prev.photoCount || (Array.isArray(prev.images) ? prev.images.length : 0);
  const nextPhotos = next.photoCount || (Array.isArray(next.images) ? next.images.length : 0);
  if (fromHtml ? prevPhotos === 0 && nextPhotos > 0 : nextPhotos > prevPhotos) {
    diffs.push({
      field: "Фото Funko",
      summary: `Фото Funko: ${prevPhotos} -> ${nextPhotos} шт.`
    });
  }

  const prevName = normCleanText(prev.name);
  const nextName = normCleanText(next.name);
  if (prevName !== nextName && nextName) {
    diffs.push({
      field: "Имя",
      summary: prevName ? `Имя: ${prevName} -> ${nextName}` : `Имя: пусто -> ${nextName}`
    });
  }

  const prevBox = normCleanText(prev.boxNumber);
  const nextBox = normCleanText(next.boxNumber);
  if (prevBox !== nextBox && nextBox) {
    diffs.push({
      field: "Коробка",
      summary: prevBox ? `Коробка: #${prevBox} -> #${nextBox}` : `Коробка: пусто -> #${nextBox}`
    });
  }

  const prevPcs = prev.loyaltyExclusivePieceCount || 0;
  const nextPcs = next.loyaltyExclusivePieceCount || 0;
  if (nextPcs !== prevPcs && nextPcs > 0) {
    diffs.push({
      field: "Тираж",
      summary: prevPcs
        ? `Тираж: ${prevPcs.toLocaleString("ru-RU")} -> ${nextPcs.toLocaleString("ru-RU")} шт.`
        : `Тираж: ${nextPcs.toLocaleString("ru-RU")} шт.`
    });
  }

  if (fromHtml) {
    // HTML export doesn't include secondary fields (exclusivity/drop/flag/full price/desc),
    // so skip backfilling those as alerts on the first sync and only alert major changes above.
    return diffs;
  }

  const prevFlag = normCleanText(prev.loyaltyExclusiveFlag || prev.flag);
  const nextFlag = normCleanText(next.loyaltyExclusiveFlag || next.flag);
  if (prevFlag !== nextFlag && nextFlag) {
    diffs.push({
      field: "Лимитка",
      summary: prevFlag ? `Флаг: ${prevFlag} -> ${nextFlag}` : `Флаг: ${nextFlag}`
    });
  }

  if (prev.priceValue !== next.priceValue && next.priceValue !== null) {
    diffs.push({
      field: "Цена",
      summary: `Цена: ${prev.priceFormatted || "—"} -> ${next.priceFormatted}`
    });
  }

  const prevExcl = normCleanText(prev.exclusivity || prev.retailerName);
  const nextExcl = normCleanText(next.exclusivity || next.retailerName);
  if (prevExcl !== nextExcl && nextExcl) {
    diffs.push({
      field: "Эксклюзив",
      summary: prevExcl ? `Эксклюзив: ${prevExcl} -> ${nextExcl}` : `Эксклюзив: ${nextExcl}`
    });
  }

  const prevDrop = normCleanText(prev.dropInfo || prev.preSaleDate);
  const nextDrop = normCleanText(next.dropInfo || next.preSaleDate);
  if (prevDrop !== nextDrop && nextDrop) {
    diffs.push({
      field: "Дата дропа",
      summary: prevDrop ? `Дроп: ${prevDrop} -> ${nextDrop}` : `Дроп: ${nextDrop}`
    });
  }

  const prevSer = normCleanText(prev.series);
  const nextSer = normCleanText(next.series);
  if (prevSer !== nextSer && nextSer) {
    diffs.push({
      field: "Серия",
      summary: prevSer ? `Серия: ${prevSer} -> ${nextSer}` : `Серия: ${nextSer}`
    });
  }

  const prevLic = normCleanText(prev.license);
  const nextLic = normCleanText(next.license);
  if (prevLic !== nextLic && nextLic) {
    diffs.push({
      field: "Лицензия",
      summary: prevLic ? `Лицензия: ${prevLic} -> ${nextLic}` : `Лицензия: ${nextLic}`
    });
  }

  const prevDesc = normCleanText(prev.description);
  const nextDesc = normCleanText(next.description);
  if (!prevDesc && nextDesc) {
    diffs.push({
      field: "Описание",
      summary: "Добавлено описание фигурки"
    });
  }

  return diffs;
}

// ===================== STATE STORAGE =====================
function loadState() {
  const itemsMap = new Map();
  const eanDict = new Map();
  let hasPriorBaseline = false;

  if (fs.existsSync(STATE_FILE_GZ)) {
    try {
      const raw = zlib.gunzipSync(fs.readFileSync(STATE_FILE_GZ)).toString("utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        hasPriorBaseline = Boolean(parsed.hasPriorBaseline);
        if (parsed.eanDict && typeof parsed.eanDict === "object") {
          for (const [k, v] of Object.entries(parsed.eanDict)) {
            eanDict.set(k, v);
          }
        }
        if (Array.isArray(parsed.items)) {
          for (const item of parsed.items) {
            itemsMap.set(Number(item.sku), item);
          }
        }
      }
      console.log(`[STATE] Loaded ${itemsMap.size} SKUs, ${eanDict.size} EAN entries (baseline=${hasPriorBaseline})`);
    } catch (e) {
      console.error("[STATE] Failed to read state.json.gz, starting fresh:", e.message);
    }
  }

  // Optional one-time merge of JSON exported from browser extension
  if (fs.existsSync(EXTENSION_IMPORT_FILE)) {
    try {
      const imported = JSON.parse(fs.readFileSync(EXTENSION_IMPORT_FILE, "utf8"));
      if (Array.isArray(imported) && imported.length > 0) {
        let merged = 0;
        for (const item of imported) {
          const sku = Number(item.sku);
          if (!sku || itemsMap.has(sku)) continue;
          itemsMap.set(sku, item);
          merged++;
        }
        if (merged > 0) {
          hasPriorBaseline = true;
          console.log(`[STATE] Imported ${merged} records from import-from-extension.json`);
        }
      }
    } catch (e) {
      console.error("[STATE] Could not parse import-from-extension.json:", e.message);
    }
  }

  return { itemsMap, eanDict, hasPriorBaseline };
}

function saveState(itemsMap, eanDict, summaryObj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const compactItems = [];
  for (const r of itemsMap.values()) {
    if (r.kind === "uncreated_404" && !r.eanDecoded) {
      // Keep uncreated 500 stubs super compact
      compactItems.push({
        sku: r.sku,
        kind: "uncreated_404",
        checkedAt: r.checkedAt
      });
    } else if (r.kind === "already_live") {
      compactItems.push({
        sku: r.sku,
        kind: "already_live",
        name: r.name || "",
        checkedAt: r.checkedAt
      });
    } else {
      compactItems.push(r);
    }
  }

  const dictObj = {};
  for (const [k, v] of eanDict.entries()) {
    dictObj[k] = v;
  }

  const payload = JSON.stringify({
    version: "1.0",
    updatedAt: new Date().toISOString(),
    hasPriorBaseline: true,
    items: compactItems,
    eanDict: dictObj
  });

  fs.writeFileSync(STATE_FILE_GZ, zlib.gzipSync(payload, { level: 9 }));
  fs.writeFileSync(SUMMARY_FILE, JSON.stringify(summaryObj, null, 2));
  const kb = (fs.statSync(STATE_FILE_GZ).size / 1024).toFixed(1);
  console.log(`[STATE] Saved ${compactItems.length} SKUs + ${eanDict.size} EANs (${kb} KB gzip)`);
}

// ===================== 5 VERIFIED SERVER EAN DATABASES =====================
function mergeEanDictEntry(eanDict, barcode, patch) {
  const upc = normalizeBarcodeToUpc12(barcode);
  if (!upc) return null;
  const prev = eanDict.get(upc) || { upc, ean13: "0" + upc };
  const next = { ...prev };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null && v !== "") {
      next[k] = v;
    }
  }
  eanDict.set(upc, next);
  return next;
}

function synthesizeBestEanTitle(entry) {
  const pf = normCleanText(entry.pfName || "");
  const heo = normCleanText(entry.heoTitle || "");
  const kd = normCleanText(entry.kdTitle || "");
  const ibs = normCleanText(entry.ibsTitle || "");
  let ew = normCleanText(entry.ewTitle || "");
  if (ew) ew = ew.replace(/\s+Funko\s+Pop!?\s+Figur$/i, "").trim();

  let best = pf || heo || kd || ibs || ew;
  if (best && ew && /glow in the dark/i.test(ew) && !/glow/i.test(best)) {
    best += " (Glow-in-the-Dark)";
  }
  return best;
}

function applyEanEntryToRecord(rec, entry) {
  if (!rec || !entry || rec.kind === "already_live") return { changed: false, notes: [] };
  const prevHadAnyName = Boolean(normCleanText(rec.name) || normCleanText(rec.eanName));
  const prevEanName = normCleanText(rec.eanName);
  const prevEanImg = rec.eanImageUrl || "";
  const prevEanEta = rec.eanExactEta || "";

  const bestName = synthesizeBestEanTitle(entry);
  const hasExtra = Boolean(bestName || entry.heoImageUrl || entry.kdImageUrl || entry.heoEta || entry.kdEta);
  if (!hasExtra) return { changed: false, notes: [] };

  const sources = [];
  if (entry.pfName) sources.push("Palletfly");
  if (entry.heoTitle || entry.heoImageUrl) sources.push("Heo");
  if (entry.ewTitle) sources.push("Elbenwald");
  if (entry.kdTitle) sources.push("KnihyDobrovsky");
  if (entry.ibsTitle) sources.push("IBS");

  const allFlagText = [
    entry.pfName,
    entry.heoTitle,
    entry.ewTitle,
    entry.kdTitle,
    entry.ibsTitle,
    entry.heoDescription,
    entry.ewDescription
  ]
    .filter(Boolean)
    .join(" ");

  rec.upc = rec.upc || entry.upc;
  rec.ean13 = rec.upc ? "0" + rec.upc : entry.ean13 || "";
  rec.eanDecoded = true;
  rec.eanName = bestName || rec.eanName || "";
  rec.eanSources = sources;
  rec.eanWholesaleUsd = entry.pfWholesaleUsd || rec.eanWholesaleUsd || "";
  rec.eanMoq = entry.pfMoq ?? rec.eanMoq ?? null;
  rec.eanCasePack = entry.pfCasePack ?? entry.heoCasePack ?? rec.eanCasePack ?? null;
  rec.eanEurPrice = entry.ewPriceEur || entry.heoPriceEur || entry.ibsPriceEur || rec.eanEurPrice || "";
  rec.eanB2bCreatedDate = entry.ewCreatedDate || rec.eanB2bCreatedDate || "";
  rec.eanExactEta = entry.heoEta || entry.kdEta || rec.eanExactEta || "";
  rec.eanBoxNumber = entry.kdBoxNumber || rec.eanBoxNumber || "";
  rec.eanDescription = entry.heoDescription || entry.ewDescription || rec.eanDescription || "";
  rec.eanGrams = entry.heoGrams ?? entry.ewGrams ?? rec.eanGrams ?? null;
  rec.eanAsin = entry.pfAsin || rec.eanAsin || "";
  rec.eanImageUrl =
    entry.heoImageUrl ||
    entry.kdImageUrl ||
    entry.ibsImageUrl ||
    entry.ewImageUrl ||
    entry.pfImageUrl ||
    rec.eanImageUrl ||
    "";
  rec.eanHasChaseHint = /styles may vary|\bchase\b/i.test(allFlagText);
  rec.eanHasGitdHint = /glow[- ]in[- ]the[- ]dark|im dunkeln leuchtet|leuchtet im dunkeln|\bgitd\b/i.test(allFlagText);
  rec.eanHasFlockedHint = /\bflocked\b|\bbeflockt\b/i.test(allFlagText);
  rec.eanLinks = {
    palletfly: entry.pfUrl || rec.eanLinks?.palletfly || "",
    heo: entry.heoUrl || rec.eanLinks?.heo || "",
    elbenwald: entry.ewUrl || rec.eanLinks?.elbenwald || "",
    knihydobrovsky: entry.kdUrl || rec.eanLinks?.knihydobrovsky || "",
    ibs: entry.ibsUrl || rec.eanLinks?.ibs || ""
  };

  normalizeRecordKind(rec);

  const notes = [];
  if (!prevHadAnyName && bestName) {
    notes.push(`Раскрыто имя по EAN (${sources.join(", ")}): ${bestName}`);
  } else if (!rec.seededFromHtml && prevEanName && bestName && prevEanName !== bestName && !normCleanText(rec.name)) {
    notes.push(`Уточнено имя по EAN: ${bestName}`);
  }
  if (!rec.seededFromHtml && !rec.hasPhotos && !prevEanImg && rec.eanImageUrl) {
    notes.push("Появилось превью-фото в B2B-базе");
  }
  if (!rec.seededFromHtml && !prevEanEta && rec.eanExactEta) {
    notes.push(`Появилась дата релиза (ETA): ${rec.eanExactEta}`);
  }
  return { changed: notes.length > 0, notes };
}

// 1. Palletfly
async function fetchPalletfly(eanDict, isInitial) {
  const maxPages = isInitial ? 25 : 6;
  const baseUrl =
    "https://api.palletfly.com/filter_product_listings?wholesale=true&brands=FUNKO&page_size=200&showOutOfStock=true&catalog=wholesale&order_by=-id&format=json";
  let ingested = 0;

  for (let p = 1; p <= maxPages; p++) {
    try {
      const r = await fetchWithTimeout(`${baseUrl}&page=${p}`, {}, 15000);
      if (!r.ok) break;
      const j = await r.json();
      const rows = Array.isArray(j?.[0]) ? j[0] : [];
      if (rows.length === 0) break;
      for (const row of rows) {
        const upc = normalizeBarcodeToUpc12(row.upc);
        if (!upc || (!upc.startsWith("889698") && !upc.startsWith("199014"))) continue;
        const priceNum = Number(row.price);
        const pfWholesaleUsd = !Number.isNaN(priceNum) && priceNum > 0 ? `$${priceNum.toFixed(2)}` : "";
        let pfImageUrl = "";
        if (row.image_url) {
          pfImageUrl = row.image_url.startsWith("http")
            ? row.image_url
            : `https://palletfly-public.s3.amazonaws.com/${row.image_url.replace(/^\/+/, "")}`;
        }
        mergeEanDictEntry(eanDict, upc, {
          pfName: normCleanText(row.name || ""),
          pfWholesaleUsd,
          pfMoq: row.moq || null,
          pfCasePack: row.case_pack || null,
          pfAsin: row.asin || "",
          pfImageUrl,
          pfUrl: `https://www.palletfly.com/products/brand/Funko?search=${upc}&showOutOfStock=true`
        });
        ingested++;
      }
    } catch (_) {
      break;
    }
  }
  return ingested;
}

// 2. Heo (EU #1 B2B Distributor)
async function fetchHeo(eanDict, isInitial) {
  const queries = [
    { searchParams: "Me57_FCoS", limit: 1200 },
    { searchParams: "Me57_FPrO", limit: 250 },
    { searchParams: "Me57_O6", limit: isInitial ? 800 : 400 }
  ];
  let ingested = 0;

  for (const q of queries) {
    try {
      const r = await fetchWithTimeout(
        "https://www.heo.com/api/articles",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            language: "en",
            offset: 0,
            limit: q.limit,
            overview: false,
            searchParams: q.searchParams
          })
        },
        20000
      );
      if (!r.ok) continue;
      const j = await r.json();
      const arts = Array.isArray(j?.articles) ? j.articles : [];
      for (const art of arts) {
        const fkCode = String(art.articleNumber || art.articleNumbers?.[0] || art.baseNumber || "").trim();
        const info = Array.isArray(art.information) ? art.information[0] || {} : {};
        const stInfo = Array.isArray(art.stateInformation) ? art.stateInformation[0] || {} : {};

        let upc = normalizeBarcodeToUpc12(info.barcode || art.barcode || "");
        if (!upc && /^FK(\d{5,6})$/i.test(fkCode)) {
          upc = calcUPC(fkCode.replace(/^FK/i, ""));
        }
        if (!upc || (!upc.startsWith("889698") && !upc.startsWith("199014"))) continue;

        const title = normCleanText(art.localization?.enName || art.localization?.deName || art.name || "");
        const desc = htmlToPlainText(art.localization?.enDescription || art.localization?.deDescription || "");
        const bigImg = art.images?.main?.big;
        const normImg = art.images?.main?.normal;
        const prevImg = art.images?.preview;
        let imgUrl = "";
        if (bigImg?.path && bigImg?.file) imgUrl = `https://www.heomedia.com${bigImg.path}${bigImg.file}`;
        else if (normImg?.path && normImg?.file) imgUrl = `https://www.heomedia.com${normImg.path}${normImg.file}`;
        else if (prevImg?.path && prevImg?.file) imgUrl = `https://www.heomedia.com${prevImg.path}${prevImg.file}`;
        else if (art.image && String(art.image).startsWith("http")) {
          imgUrl = String(art.image).replace(/\/t_(fk\d+)/i, "/x_$1");
        }

        const rawEta = String(stInfo.etaDate || "").slice(0, 10);
        const evpVal = typeof info.evp === "number" && info.evp > 0 ? `${info.evp.toFixed(2)} €` : "";

        mergeEanDictEntry(eanDict, upc, {
          heoFk: fkCode,
          heoTitle: title,
          heoDescription: desc,
          heoEta: rawEta,
          heoPriceEur: evpVal,
          heoGrams: info.weight || null,
          heoCasePack: info.producerCaseQuantity || null,
          heoImageUrl: imgUrl,
          heoUrl: fkCode ? `https://www.heo.com/en/de/product/${fkCode}` : ""
        });
        ingested++;
      }
    } catch (_) {}
  }
  return ingested;
}

// 3. Elbenwald (10-digit UPC prefix suggest JSON)
async function fetchElbenwaldPrefixes(eanDict, itemsMap) {
  const prefixes = new Set();
  for (const r of itemsMap.values()) {
    if (!isDb404Kind(r.kind) || r.kind === "went_live") continue;
    if (normCleanText(r.name) || r.eanDecoded) continue;
    if (r.kind !== "404_extra_data" && !r.isLimited) continue;
    const upc = r.upc || calcUPC(r.sku);
    if (upc && upc.length >= 10) prefixes.add(upc.slice(0, 10));
  }

  const list = Array.from(prefixes).slice(0, 80);
  const seenHandles = new Set();
  let matched = 0;

  for (const pref of list) {
    try {
      const r = await fetchWithTimeout(
        `https://elbenwald.de/search/suggest.json?q=${encodeURIComponent(pref)}&resources[type]=product&resources[limit]=10`,
        {},
        10000
      );
      if (!r.ok) continue;
      const j = await r.json();
      const prods = j?.resources?.results?.products || [];
      for (const p of prods) {
        const handle = p.handle || (p.url ? p.url.split("/products/")[1]?.split("?")[0] : "");
        if (!handle || seenHandles.has(handle)) continue;
        seenHandles.add(handle);
        try {
          const rp = await fetchWithTimeout(`https://elbenwald.de/products/${encodeURIComponent(handle)}.json`, {}, 10000);
          if (!rp.ok) continue;
          const jp = await rp.json();
          const prod = jp?.product;
          if (!prod) continue;
          const v = prod.variants?.[0] || {};
          const upc = normalizeBarcodeToUpc12(v.barcode || "");
          if (!upc || (!upc.startsWith("889698") && !upc.startsWith("199014"))) continue;
          mergeEanDictEntry(eanDict, upc, {
            ewTitle: normCleanText(prod.title || ""),
            ewPriceEur: v.price ? `${v.price} €` : "",
            ewCreatedDate: prod.created_at ? String(prod.created_at).slice(0, 10) : "",
            ewDescription: htmlToPlainText(prod.body_html || ""),
            ewGrams: v.grams || null,
            ewImageUrl: prod.image?.src || prod.images?.[0]?.src || "",
            ewUrl: `https://elbenwald.de/products/${handle}`
          });
          matched++;
        } catch (_) {}
      }
    } catch (_) {}
  }
  return matched;
}

// 4. KnihyDobrovsky (CZ bookstore — strict Funko GS1 gtin13 + exact DD.MM.YYYY date)
function parseKnihyDobrovskyProductHtml(eanDict, html, pageUrl) {
  if (!html) return false;
  let gtin = "";
  let title = "";
  let imgUrl = "";
  const lds = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of lds) {
    try {
      const obj = JSON.parse(m[1].trim());
      const nodes = Array.isArray(obj) ? obj : [obj];
      for (const n of nodes) {
        if (n?.["@type"] === "Product" || n?.gtin13 || n?.gtin) {
          if (n.gtin13 || n.gtin) gtin = String(n.gtin13 || n.gtin).trim();
          if (n.name && !title) title = normCleanText(n.name);
          if (n.image && !imgUrl) {
            const rawImg = Array.isArray(n.image) ? n.image[0] : String(n.image);
            if (rawImg && !/default\.image\.png|placeholder/i.test(rawImg)) imgUrl = rawImg;
          }
        }
      }
    } catch (_) {}
  }
  const cleanGtin = gtin.replace(/\D/g, "");
  if (!/^(?:0889698|889698|0199014|199014)\d{6}$/.test(cleanGtin) || !title) return false;
  const etaMatch = html.match(/datum\s+vyd[aá]n[ií][^0-9]{0,80}(\d{1,2}\.\s*\d{1,2}\.\s*202\d)/i);
  const boxMatch = title.match(/#(\d{1,5})\b/);
  mergeEanDictEntry(eanDict, cleanGtin, {
    kdTitle: title,
    kdBoxNumber: boxMatch ? boxMatch[1] : "",
    kdEta: etaMatch ? etaMatch[1].replace(/\s+/g, "") : "",
    kdImageUrl: imgUrl,
    kdUrl: pageUrl
  });
  return true;
}

async function fetchKnihyDobrovsky(eanDict) {
  let ingested = 0;
  const seenSlugs = new Set();
  for (const q of ["08896989", "Funko"]) {
    try {
      const r = await fetchWithTimeout(
        `https://www.knihydobrovsky.cz/vyhledavani?sort=1&search=${encodeURIComponent(q)}`,
        { headers: { "Accept-Language": "cs-CZ,cs;q=0.9" } },
        15000
      );
      if (!r.ok) continue;
      const html = await r.text();
      const links = [...new Set([...html.matchAll(/href="(\/(?:kniha|hra|figurka|darek|zbozi)\/[^"]*funko[^"]*)"/gi)].map((m) => m[1]))];
      for (const slug of links) {
        if (slug.includes("poskozene") || slug.includes("?") || seenSlugs.has(slug)) continue;
        seenSlugs.add(slug);
        if (seenSlugs.size >= 16) break;
      }
    } catch (_) {}
  }

  for (const slug of seenSlugs) {
    try {
      const url = `https://www.knihydobrovsky.cz${slug}`;
      const rp = await fetchWithTimeout(url, {}, 12000);
      if (!rp.ok) continue;
      if (parseKnihyDobrovskyProductHtml(eanDict, await rp.text(), url)) ingested++;
    } catch (_) {}
  }
  return ingested;
}

// 5. IBS + Algolia (dynamic 1h key, index prd_IBS_year_desc, strict Funko GS1 EAN-13)
async function fetchIbsAlgolia(eanDict) {
  let ingested = 0;
  try {
    const rKey = await fetchWithTimeout("https://www.ibs.it/algolia-search-config", {}, 12000);
    if (!rKey.ok) return 0;
    const jKey = await rKey.json();
    const apiKey = jKey?.apiKey;
    if (!apiKey) return 0;

    const queries = [
      { query: "08896989", limit: 100 },
      { query: "08896988", limit: 100 },
      { query: "0199014", limit: 50 },
      { query: "Funko Pop Vinyl", limit: 100 }
    ];
    const r = await fetchWithTimeout(
      `https://fbvfk8aigy-dsn.algolia.net/1/indexes/*/queries?x-algolia-api-key=${encodeURIComponent(
        apiKey
      )}&x-algolia-application-id=FBVFK8AIGY`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Referer: "https://www.ibs.it/",
          Origin: "https://www.ibs.it"
        },
        body: JSON.stringify({
          requests: queries.map((q) => ({
            indexName: "prd_IBS_year_desc",
            params: `query=${encodeURIComponent(q.query)}&hitsPerPage=${q.limit}`
          }))
        })
      },
      15000
    );
    if (!r.ok) return 0;
    const j = await r.json();
    for (const res of j?.results || []) {
      for (const h of res?.hits || []) {
        const ean = String(h.ean || h.objectID || h.gtin || "").replace(/\D/g, "");
        if (!/^(?:0889698|889698|0199014|199014)\d{6}$/.test(ean)) continue;
        const title = normCleanText(h.title || h.name || h.descrizione || "");
        if (!title) continue;
        const priceVal = Number(h.price || h.prezzo || 0);
        const rawImg = h.image || h.imageUrl || "";
        const imgUrl = rawImg && rawImg.startsWith("http") && !/no[-_]?image|placeholder/i.test(rawImg) ? rawImg : "";
        const slugUrl = h.url
          ? String(h.url).startsWith("http")
            ? h.url
            : `https://www.ibs.it${h.url}`
          : `https://www.ibs.it/algolia-search?query=${ean}`;
        mergeEanDictEntry(eanDict, ean, {
          ibsTitle: title,
          ibsPriceEur: priceVal > 0 ? `${priceVal.toFixed(2)} €` : "",
          ibsImageUrl: imgUrl,
          ibsUrl: slugUrl
        });
        ingested++;
      }
    }
  } catch (_) {}
  return ingested;
}

// ===================== FUNKO.COM PARSER & AIMD SCANNER =====================
async function fetchSitemapLiveSet() {
  const set = new Set();
  try {
    const r = await fetchWithTimeout(`${FUNKO_ORIGIN}/csitemap_product.xml`, { headers: { Accept: "application/xml" } }, 45000);
    if (!r.ok) {
      console.warn(`[SITEMAP] HTTP ${r.status} — continuing without sitemap pre-filter`);
      return set;
    }
    const body = await r.text();
    const re = /\/(\d{4,7})\.html<\/loc>/g;
    let m;
    while ((m = re.exec(body)) !== null) {
      set.add(Number(m[1]));
    }
    console.log(`[SITEMAP] Loaded ${set.size} live published SKUs`);
  } catch (e) {
    console.warn(`[SITEMAP] Error (${e.message}) — continuing with online===false filter`);
  }
  return set;
}

function parseSkuResponse(sku, httpStatus, data, inSitemap, prevRec, eanDict) {
  const now = new Date().toISOString();
  const upc = calcUPC(sku);

  if (httpStatus !== 200 || !data || data.success === false || !data.product) {
    const uncreated = {
      sku,
      kind: "uncreated_404",
      httpStatus,
      online: false,
      inSitemap: Boolean(inSitemap),
      upc,
      ean13: upc ? "0" + upc : "",
      eanDecoded: prevRec?.eanDecoded || false,
      eanName: prevRec?.eanName || "",
      eanSources: prevRec?.eanSources || [],
      eanWholesaleUsd: prevRec?.eanWholesaleUsd || "",
      eanEurPrice: prevRec?.eanEurPrice || "",
      eanExactEta: prevRec?.eanExactEta || "",
      eanImageUrl: prevRec?.eanImageUrl || "",
      eanLinks: prevRec?.eanLinks || {},
      checkedAt: now
    };
    const cached = upc ? eanDict.get(upc) : null;
    if (cached) applyEanEntryToRecord(uncreated, cached);
    return { rec: uncreated, diffs: [], isNew404: false };
  }

  const p = data.product;
  const wasTracked404 = Boolean(prevRec && isDb404Kind(prevRec.kind) && !prevRec.online);

  if (p.online && !wasTracked404) {
    return {
      rec: {
        sku,
        kind: "already_live",
        online: true,
        name: p.productName || "",
        checkedAt: now
      },
      diffs: [],
      isNew404: false
    };
  }

  const hiRes = (p.images?.["hi-res"] || [])
    .map((img) => normalizeImgUrl(img.url))
    .filter((u) => u && !u.includes("missing-product-image"));
  const largeImgs = (p.images?.large || [])
    .map((img) => normalizeImgUrl(img.url))
    .filter((u) => u && !u.includes("missing-product-image"));
  const photos = hiRes.length > 0 ? hiRes : largeImgs;

  const descText = htmlToPlainText(p.longDescription || p.shortDescription || p.productDescription || "");
  const heightMatch = descText.match(/approximately\s+([\d.]+\s*in\s*(?:\([^)]+\))?)/i);

  const loyaltyFlag = p.loyaltyExclusiveFlag && p.loyaltyExclusiveFlag !== "null" ? String(p.loyaltyExclusiveFlag) : "";
  const pieceCount =
    typeof p.loyaltyExclusivePieceCount === "number" && p.loyaltyExclusivePieceCount > 0
      ? p.loyaltyExclusivePieceCount
      : null;
  const generalFlag = p.flag && p.flag !== "null" ? String(p.flag) : "";

  const isLimited = Boolean(
    pieceCount ||
      loyaltyFlag ||
      p.isRetailerLEProduct ||
      p.isLoyaltyExclusive ||
      p.isFeaturedAccessLoyaltyExclusive ||
      p.isInstantAccessLoyaltyExclusive ||
      p.isSweepstakeLoyaltyExclusive ||
      p.isSweepstakesV2 ||
      /supreme|legendary|grail|ultra|royalty|limited/i.test(generalFlag) ||
      /limited edition/i.test(p.series || "")
  );

  const salesPriceVal = p.price?.sales?.value ?? p.listPrice ?? null;
  const salesPriceFmt = p.price?.sales?.formatted || (salesPriceVal !== null ? `$${salesPriceVal}` : "—");
  const badges = p.badgesJSON?.badges || {};
  const badgeMsgs = p.badgesJSON?.messages || {};
  const dropInfo =
    p.dropsAtObj && p.dropsAtObj.formattedDropDate
      ? `${p.dropsAtObj.formattedDropDate} ${p.dropsAtObj.formattedDropTime || ""} ${p.dropsAtObj.timeZone || ""}`.trim()
      : "";

  const rec = {
    sku,
    kind: "404_plain",
    httpStatus: 200,
    online: Boolean(p.online),
    wentLiveFrom404: Boolean(p.online && wasTracked404),
    inSitemap: Boolean(inSitemap),
    name: p.productName || p.productTitle || "",
    boxNumber: p.boxNumber || "",
    series: p.series || "",
    license: p.license || "",
    sublicense: p.sublicense || "",
    fandom: p.fandom || "",
    category: p.primaryCategory?.displayName || "",
    priceFormatted: salesPriceFmt,
    priceValue: salesPriceVal,
    isLimited,
    loyaltyExclusiveFlag: loyaltyFlag,
    loyaltyExclusivePieceCount: pieceCount,
    flag: generalFlag,
    exclusivity: p.exclusivity || "",
    retailerName: p.retailerName || "",
    hasOctane5:
      (typeof p.pdpContent === "string" && p.pdpContent.toLowerCase().includes("octane5")) ||
      descText.toLowerCase().includes("octane5"),
    maxOrderQty: p.maxOrderQuantity ?? p.maxOrderQty ?? (Array.isArray(p.quantities) ? p.quantities.length : 0),
    preSaleDate: p.preSaleDate || "",
    shipDateMsg: p.shipDateMsg || "",
    dropInfo,
    isChase: Boolean(badges.isChanceOfChase),
    specialFeature: badgeMsgs.productFeatures?.displayValue || p.productFeature || "",
    figureHeight: heightMatch ? heightMatch[1] : "",
    description: descText,
    hasPhotos: photos.length > 0,
    photoCount: photos.length,
    images: photos,
    pdpLink: p.pdpLink || `${FUNKO_ORIGIN}/${sku}.html`,
    upc,
    ean13: upc ? "0" + upc : "",
    eanDecoded: prevRec?.eanDecoded || false,
    eanName: prevRec?.eanName || "",
    eanSources: prevRec?.eanSources || [],
    eanWholesaleUsd: prevRec?.eanWholesaleUsd || "",
    eanMoq: prevRec?.eanMoq ?? null,
    eanCasePack: prevRec?.eanCasePack ?? null,
    eanEurPrice: prevRec?.eanEurPrice || "",
    eanB2bCreatedDate: prevRec?.eanB2bCreatedDate || "",
    eanExactEta: prevRec?.eanExactEta || "",
    eanBoxNumber: prevRec?.eanBoxNumber || "",
    eanDescription: prevRec?.eanDescription || "",
    eanGrams: prevRec?.eanGrams ?? null,
    eanAsin: prevRec?.eanAsin || "",
    eanImageUrl: prevRec?.eanImageUrl || "",
    eanHasChaseHint: prevRec?.eanHasChaseHint || false,
    eanHasGitdHint: prevRec?.eanHasGitdHint || false,
    eanHasFlockedHint: prevRec?.eanHasFlockedHint || false,
    eanLinks: prevRec?.eanLinks || {},
    checkedAt: now
  };

  const cachedEan = upc ? eanDict.get(upc) : null;
  if (cachedEan) {
    applyEanEntryToRecord(rec, cachedEan);
  }
  normalizeRecordKind(rec);

  const isBrandNew404 = !prevRec || prevRec.kind === "uncreated_404";
  const diffs = detectRecordUpdates(prevRec, rec);
  return { rec, diffs, isNew404: isBrandNew404 };
}

// ===================== HISTORY LOG (for /day, /week, /month, /period commands) =====================
function loadHistoryEvents() {
  if (!fs.existsSync(HISTORY_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    return Array.isArray(parsed?.events) ? parsed.events : [];
  } catch (e) {
    console.warn("[HISTORY] Could not read history.json:", e.message);
    return [];
  }
}

function saveHistoryEvents(prevEvents, newEvents) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const cutoffMs = Date.now() - 95 * 24 * 3600 * 1000;
  const combined = [...newEvents, ...prevEvents].filter((ev) => {
    const t = Date.parse(ev?.ts || "");
    return !Number.isNaN(t) && t >= cutoffMs;
  });
  const trimmed = combined.slice(0, 8000);
  fs.writeFileSync(
    HISTORY_FILE,
    JSON.stringify({
      updatedAt: new Date().toISOString(),
      totalEvents: trimmed.length,
      events: trimmed
    })
  );
  const kb = (fs.statSync(HISTORY_FILE).size / 1024).toFixed(1);
  console.log(`[HISTORY] Saved ${trimmed.length} events (+${newEvents.length} new, ${kb} KB)`);
}

// ===================== TELEGRAM MULTI-SUBSCRIBER NOTIFIER =====================
const STATIC_CHAT_IDS = TG_CHAT_ID
  ? TG_CHAT_ID.split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  : [];
const ADMIN_CHAT_ID = STATIC_CHAT_IDS[0] || "";
const activeRecipients = new Set(STATIC_CHAT_IDS);
let lastRecipientsSyncAt = 0;

async function refreshRecipients(force = false) {
  if (!SUBSCRIBERS_API_URL || !WORKER_API_SECRET) return Array.from(activeRecipients);
  if (!force && Date.now() - lastRecipientsSyncAt < 5000) {
    return Array.from(activeRecipients);
  }
  lastRecipientsSyncAt = Date.now();
  try {
    const r = await fetchWithTimeout(
      SUBSCRIBERS_API_URL,
      {
        headers: {
          Authorization: `Bearer ${WORKER_API_SECRET}`,
          Accept: "application/json"
        }
      },
      12000
    );
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j?.subscribers)) {
        activeRecipients.clear();
        for (const id of STATIC_CHAT_IDS) activeRecipients.add(String(id));
        for (const id of j.subscribers) {
          if (id !== undefined && id !== null && String(id).trim()) {
            activeRecipients.add(String(id).trim());
          }
        }
        console.log(`[TG] Active recipients synced: ${activeRecipients.size} chat(s)`);
      }
    } else {
      console.warn(`[TG] Subscribers API returned HTTP ${r.status}`);
    }
  } catch (e) {
    console.warn(`[TG] Could not fetch subscribers from Worker: ${e.message}`);
  }
  return Array.from(activeRecipients);
}

async function pushLiveEventToWorker(sku, type, rec, notes) {
  if (DRY_RUN || !SUBSCRIBERS_API_URL || !WORKER_API_SECRET) return;
  try {
    const eventUrl = SUBSCRIBERS_API_URL.replace(/\/subscribers\/?$/, "/event");
    const entry = {
      ts: new Date().toISOString(),
      sku,
      type,
      title: rec.name || rec.eanName || rec.series || `SKU ${sku}`,
      name: rec.name || "",
      eanName: rec.eanName || "",
      boxNumber: rec.boxNumber || rec.eanBoxNumber || "",
      price: rec.priceFormatted && rec.priceFormatted !== "—" ? rec.priceFormatted : rec.eanEurPrice || rec.eanWholesaleUsd || "",
      series: rec.series || "",
      license: rec.license || "",
      isLimited: Boolean(rec.isLimited),
      pieceCount: rec.loyaltyExclusivePieceCount || null,
      notes: notes || [],
      imgUrl: rec.hasPhotos ? rec.images[0] : rec.eanImageUrl || "",
      photoCount: rec.photoCount || 0,
      eanSources: rec.eanSources || [],
      eanEta: rec.eanExactEta || "",
      pdpLink: rec.pdpLink || `${FUNKO_ORIGIN}/${sku}.html`
    };
    await fetchWithTimeout(
      eventUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WORKER_API_SECRET}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(entry)
      },
      8000
    );
  } catch (_) {}
}

async function markBlockedRecipient(chatId) {
  const cid = String(chatId);
  if (cid === ADMIN_CHAT_ID) return;
  activeRecipients.delete(cid);
  if (!SUBSCRIBERS_API_URL || !WORKER_API_SECRET) return;
  try {
    const unsubUrl = SUBSCRIBERS_API_URL.replace(/\/subscribers\/?$/, "/unsubscribe");
    await fetchWithTimeout(
      unsubUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WORKER_API_SECRET}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ chatId: cid })
      },
      8000
    );
  } catch (_) {}
}

async function tgApiJson(method, bodyObj) {
  if (DRY_RUN) return { ok: true, dryRun: true };
  if (!TG_BOT_TOKEN || !bodyObj?.chat_id) return { ok: false, error: "No TG credentials" };

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetchWithTimeout(
        `https://api.telegram.org/bot${TG_BOT_TOKEN}/${method}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(bodyObj)
        },
        20000
      );
      const j = await r.json().catch(() => ({ ok: false }));
      if (j.ok) return j;
      if (r.status === 403 || (r.status === 400 && /chat not found/i.test(j.description || ""))) {
        console.warn(`[TG] Chat ${bodyObj.chat_id} blocked/unreachable — skipping.`);
        await markBlockedRecipient(bodyObj.chat_id);
        return j;
      }
      if (r.status === 429 && j.parameters?.retry_after) {
        await sleep((j.parameters.retry_after + 1) * 1000);
        continue;
      }
      if (attempt === 3) {
        console.error(`[TG] ${method} failed for ${bodyObj.chat_id}:`, j.description || r.status);
        return j;
      }
    } catch (err) {
      if (attempt === 3) {
        console.error(`[TG] ${method} network error for ${bodyObj.chat_id}:`, err?.cause?.code || err?.message || err);
        return { ok: false, error: String(err?.message || err) };
      }
    }
    await sleep(1500 * attempt);
  }
  return { ok: false };
}

async function sendTelegramText(htmlText, disablePreview = true, opts = {}) {
  const chunks = [];
  if (htmlText.length <= 4000) {
    chunks.push(htmlText);
  } else {
    let buf = "";
    for (const line of htmlText.split("\n")) {
      if ((buf + "\n" + line).length > 3900) {
        chunks.push(buf);
        buf = line;
      } else {
        buf = buf ? `${buf}\n${line}` : line;
      }
    }
    if (buf) chunks.push(buf);
  }

  const targets = opts.adminOnly
    ? ADMIN_CHAT_ID
      ? [ADMIN_CHAT_ID]
      : []
    : await refreshRecipients(false);

  if (DRY_RUN) {
    for (const chunk of chunks) {
      console.log(
        `\n--- [DRY-RUN TELEGRAM TEXT -> ${targets.length || 1} chat(s)] ---\n` + chunk + "\n-------------------------------"
      );
    }
    return;
  }

  for (const chunk of chunks) {
    for (const chatId of targets) {
      await tgApiJson("sendMessage", {
        chat_id: chatId,
        text: chunk,
        parse_mode: "HTML",
        disable_web_page_preview: disablePreview
      });
      await sleep(targets.length > 1 ? 120 : 1050);
    }
    if (targets.length > 1) await sleep(950);
  }
}

async function sendTelegramPhotoCard(imgUrl, captionHtml) {
  const targets = await refreshRecipients(false);
  if (DRY_RUN) {
    console.log(
      `\n--- [DRY-RUN TELEGRAM PHOTO -> ${targets.length || 1} chat(s): ${imgUrl}] ---\n${captionHtml}\n-------------------------------`
    );
    return true;
  }
  if (!TG_BOT_TOKEN || targets.length === 0) return false;

  // Download photo ONCE, upload multipart to first subscriber, reuse Telegram file_id for all remaining subscribers!
  let imgBlob = null;
  let imgExt = "jpg";
  if (imgUrl) {
    try {
      const fetchImgUrl = imgUrl.includes("funko.com/dw/image") ? `${imgUrl}?sw=900&sh=900` : imgUrl;
      const imgRes = await fetchWithTimeout(fetchImgUrl, {}, 15000);
      if (imgRes.ok) {
        const arrBuf = await imgRes.arrayBuffer();
        const ct = imgRes.headers.get("content-type") || "image/jpeg";
        imgExt = ct.includes("png") ? "png" : "jpg";
        imgBlob = new Blob([arrBuf], { type: ct });
      }
    } catch (_) {}
  }

  if (imgBlob) {
    let cachedFileId = "";
    let anySent = false;
    const shortCap = captionHtml.slice(0, 1020);

    for (const chatId of targets) {
      if (cachedFileId) {
        const res = await tgApiJson("sendPhoto", {
          chat_id: chatId,
          photo: cachedFileId,
          caption: shortCap,
          parse_mode: "HTML"
        });
        if (res?.ok) anySent = true;
        await sleep(120);
        continue;
      }

      for (let attempt = 1; attempt <= 2; attempt++) {
        const fd = new FormData();
        fd.append("chat_id", chatId);
        fd.append("photo", imgBlob, `funko.${imgExt}`);
        fd.append("caption", shortCap);
        fd.append("parse_mode", "HTML");

        try {
          const tgRes = await fetchWithTimeout(
            `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendPhoto`,
            { method: "POST", body: fd },
            25000
          );
          const tgJson = await tgRes.json().catch(() => ({ ok: false }));
          if (tgJson.ok) {
            anySent = true;
            const sizes = tgJson.result?.photo;
            if (Array.isArray(sizes) && sizes.length > 0) {
              cachedFileId = sizes[sizes.length - 1].file_id || "";
            }
            break;
          }
          if (tgRes.status === 403 || (tgRes.status === 400 && /chat not found/i.test(tgJson.description || ""))) {
            await markBlockedRecipient(chatId);
            break;
          }
          if (tgRes.status === 429 && tgJson.parameters?.retry_after) {
            await sleep((tgJson.parameters.retry_after + 1) * 1000);
            continue;
          }
          break;
        } catch (_) {
          break;
        }
      }
      await sleep(targets.length > 1 ? 150 : 1100);
    }

    if (anySent) {
      if (targets.length > 1) await sleep(900);
      return true;
    }
  }

  // Clean fallback to text message with direct photo link
  const fallbackText = imgUrl
    ? `${captionHtml}\nФото: <a href="${escHtml(imgUrl)}">Открыть изображение</a>`
    : captionHtml;
  await sendTelegramText(fallbackText, false);
  return true;
}

function formatAlertCard(event) {
  const r = event.rec;
  const headerMap = {
    new_photo_leak: "НОВЫЙ СЛИВ С ФОТО (404)",
    got_photos: "ЗАГРУЖЕНЫ ФОТО НА FUNKO (404)",
    went_live: "ВЫШЛА В ПРОДАЖУ НА FUNKO.COM (БЫЛА 404)",
    limited_update: "ЛИМИТКА / ТИРАЖ (404)",
    field_update: "ОБНОВЛЕНИЕ 404-КАРТОЧКИ",
    ean_unlocked: "РАСКРЫТО ЧЕРЕЗ EAN-БАЗЫ",
    new_extra_data: "НОВАЯ 404-КАРТОЧКА С ДАННЫМИ"
  };

  const title = r.name || r.eanName || r.series || `Скрытая карточка SKU ${r.sku}`;
  const lines = [];
  lines.push(`<b>${headerMap[event.type] || "ОБНОВЛЕНИЕ FUNKO"}</b>`);
  lines.push("");
  lines.push(`<b>${escHtml(title)}</b>`);
  if (!r.name && r.eanName) {
    lines.push(`<i>На Funko имя скрыто — раскрыто по EAN (${escHtml((r.eanSources || []).join(", "))})</i>`);
  }

  const metaLine = [`SKU: <code>${r.sku}</code>`];
  const box = r.boxNumber || r.eanBoxNumber;
  if (box) metaLine.push(`Коробка: <b>#${escHtml(box)}</b>`);
  const price = r.priceFormatted && r.priceFormatted !== "—" ? r.priceFormatted : r.eanEurPrice || r.eanWholesaleUsd;
  if (price) metaLine.push(`Цена: <b>${escHtml(price)}</b>`);
  lines.push(metaLine.join(" | "));

  if (r.series || r.license) {
    const showLic = r.license && r.license.toLowerCase() !== (r.series || "").toLowerCase();
    lines.push(
      `Серия: ${escHtml(r.series || "—")}${showLic ? ` (${escHtml(r.license)}${r.sublicense ? " / " + escHtml(r.sublicense) : ""})` : ""}`
    );
  }

  if (r.isLimited || r.loyaltyExclusiveFlag || r.loyaltyExclusivePieceCount) {
    const flagStr = (r.loyaltyExclusiveFlag || r.flag || "LIMITED").toUpperCase();
    const pcsStr = r.loyaltyExclusivePieceCount ? ` — ${r.loyaltyExclusivePieceCount.toLocaleString("ru-RU")} шт.` : "";
    lines.push(`Лимитка: <b>${escHtml(flagStr)}${pcsStr}</b>`);
  }

  if (r.exclusivity || r.retailerName) {
    lines.push(`Эксклюзив: ${escHtml(r.exclusivity || r.retailerName)}`);
  }

  if (r.dropInfo || r.preSaleDate) {
    lines.push(`Дроп / Предзаказ: <b>${escHtml(r.dropInfo || r.preSaleDate)}</b>`);
  }

  const hints = [];
  if (r.isChase || r.eanHasChaseHint) hints.push("Chase");
  if (r.eanHasGitdHint) hints.push("Glow-in-the-Dark");
  if (r.eanHasFlockedHint) hints.push("Flocked");
  if (r.hasOctane5) hints.push("Octane5");
  if (r.figureHeight) hints.push(r.figureHeight);
  if (hints.length > 0) lines.push(`Особенности: ${escHtml(hints.join(", "))}`);

  if (event.notes && event.notes.length > 0) {
    lines.push("");
    lines.push("<b>Что изменилось:</b>");
    for (const n of event.notes.slice(0, 6)) {
      lines.push(`- ${escHtml(n)}`);
    }
  }

  // B2B / EAN details
  const b2b = [];
  if (r.eanExactEta) b2b.push(`Релиз (ETA): <b>${escHtml(r.eanExactEta)}</b>`);
  if (r.eanWholesaleUsd) b2b.push(`Опт США: ${escHtml(r.eanWholesaleUsd)}`);
  if (r.eanEurPrice) b2b.push(`ЕС: ${escHtml(r.eanEurPrice)}`);
  if (r.eanB2bCreatedDate) b2b.push(`В B2B с: ${escHtml(r.eanB2bCreatedDate)}`);
  if (b2b.length > 0) {
    lines.push(`EAN-базы (${escHtml((r.eanSources || []).join(", "))}): ${b2b.join(" | ")}`);
  }

  if (!r.hasPhotos && r.eanImageUrl) {
    lines.push("<i>Прикреплено превью-фото из B2B-базы (на Funko фото ещё нет)</i>");
  }

  const ean13 = r.ean13 || calcEAN13(r.sku);
  lines.push("");
  lines.push(`Коды: <code>FU${r.sku}</code> | <code>FK${r.sku}</code> | EAN <code>${escHtml(ean13 || r.upc)}</code>`);

  const links = [];
  links.push(`<a href="${escHtml(r.pdpLink || `${FUNKO_ORIGIN}/${r.sku}.html`)}">${r.wentLiveFrom404 ? "Страница на Funko" : "Страница 404"}</a>`);
  links.push(`<a href="${FUNKO_ORIGIN}/on/demandware.store/${SITE_PATH}/Product-Variation?pid=${r.sku}">JSON</a>`);
  if (r.images && r.images.length > 1) {
    r.images.slice(0, 4).forEach((u, idx) => {
      links.push(`<a href="${escHtml(u)}">Фото ${idx + 1}</a>`);
    });
  }
  if (r.eanLinks?.heo) links.push(`<a href="${escHtml(r.eanLinks.heo)}">Heo</a>`);
  if (r.eanLinks?.palletfly) links.push(`<a href="${escHtml(r.eanLinks.palletfly)}">Palletfly</a>`);
  if (r.eanLinks?.elbenwald) links.push(`<a href="${escHtml(r.eanLinks.elbenwald)}">Elbenwald</a>`);
  lines.push(`Ссылки: ${links.join(" | ")}`);

  const imgToAttach = r.hasPhotos ? r.images[0] : r.eanImageUrl || "";
  return { caption: lines.join("\n"), imgUrl: imgToAttach };
}

function formatPlainStubsDigest(plainStubs) {
  if (plainStubs.length === 0) return "";
  // Group bare 404 stubs by series for ultra-clean reading
  const bySeries = new Map();
  for (const r of plainStubs) {
    const ser = normCleanText(r.series) || "Без названия серии";
    if (!bySeries.has(ser)) bySeries.set(ser, []);
    bySeries.get(ser).push(r.sku);
  }

  const lines = [];
  lines.push(`<b>НОВЫЕ ПУСТЫЕ 404-ЗАГЛУШКИ (ТОЛЬКО СЕРИЯ): ${plainStubs.length} шт.</b>`);
  lines.push("<i>Имена и фото пока не добавлены — бот пришлёт отдельную карточку при обновлении.</i>");
  lines.push("");

  const sortedSeries = Array.from(bySeries.entries()).sort((a, b) => Math.max(...b[1]) - Math.max(...a[1]));
  for (const [ser, skus] of sortedSeries.slice(0, 40)) {
    skus.sort((a, b) => a - b);
    const skuText =
      skus.length <= 6
        ? skus.map((s) => `<code>${s}</code>`).join(", ")
        : `<code>${skus[0]}</code>–<code>${skus[skus.length - 1]}</code> (${skus.length} шт.)`;
    lines.push(`- <b>${escHtml(ser)}:</b> ${skuText}`);
  }
  if (sortedSeries.length > 40) {
    lines.push(`... и ещё ${sortedSeries.length - 40} серий`);
  }
  return lines.join("\n");
}

function formatOverflowDigest(overflowEvents) {
  if (overflowEvents.length === 0) return "";
  const lines = [];
  lines.push(`<b>ЕЩЁ ОБНОВЛЕНИЙ В ЭТОМ ЗАПУСКЕ: ${overflowEvents.length} шт.</b>`);
  lines.push("");
  for (const ev of overflowEvents.slice(0, 45)) {
    const r = ev.rec;
    const label = r.name || r.eanName || r.series || `SKU ${r.sku}`;
    const note = ev.notes?.[0] ? ` (${ev.notes[0]})` : "";
    lines.push(`- <code>${r.sku}</code> <b>${escHtml(label)}</b>${escHtml(note)}`);
  }
  if (overflowEvents.length > 45) {
    lines.push(`... и ещё ${overflowEvents.length - 45} шт.`);
  }
  return lines.join("\n");
}

// ===================== MAIN RUNNER =====================
async function main() {
  console.log(`[START] Funko Auto-Scanner | ${formatKztTime()} | Range ${RANGE_START}-${RANGE_END} | Workers=${WORKER_COUNT} | BaseStep=${BASE_STAGGER_SEC}s`);

  if (TEST_TELEGRAM_ONLY) {
    if (!TG_BOT_TOKEN || !TG_CHAT_ID) {
      console.error("[ERROR] TG_BOT_TOKEN or TG_CHAT_ID is empty! Add them in Repository Settings -> Secrets and variables -> Actions.");
      process.exit(1);
    }
    await sendTelegramText(
      `<b>Тест связи успешен</b>\n\nСервер GitHub Actions подключён к твоему Telegram.\nВремя сервера: ${escHtml(formatKztTime())}\nРасписание: 05:00, 12:30 и 22:00 по Казахстану (UTC+5)\nДиапазон: ${RANGE_START}–${RANGE_END} + 5 EAN-баз.`
    );
    console.log("[DONE] Test Telegram message sent.");
    return;
  }

  const { itemsMap, eanDict, hasPriorBaseline } = loadState();
  const prevHistoryEvents = loadHistoryEvents();
  const isInitialBaseline = !hasPriorBaseline;

  await refreshRecipients(true);

  // Immediate Start notification to all active subscribers
  if (TG_BOT_TOKEN && activeRecipients.size > 0) {
    await sendTelegramText(
      [
        `<b>ЗАПУСК ПРОВЕРКИ FUNKO (${RANGE_START}–${RANGE_END})</b>`,
        `Старт: ${escHtml(formatKztTime())}`,
        `В базе сейчас: <b>${itemsMap.size}</b> SKU | Источники: Funko.com + ${SKIP_EAN ? "без EAN-баз" : "5 EAN-баз"}`,
        "Новые сливы, фото и изменения будут приходить сразу по мере нахождения."
      ].join("\n"),
      true
    );
  }

  const alertsMap = new Map(); // sku -> highest-priority event (for run stats)
  const plainStubsFound = [];

  // Real-time non-blocking Telegram delivery queue: sends each SKU change immediately without waiting for scan end!
  const liveTgQueue = [];
  const overflowAlerts = [];
  const sentNotesBySku = new Map();
  let liveSentCount = 0;
  let tgDrainingPromise = null;

  const PRIORITY = {
    new_photo_leak: 100,
    got_photos: 95,
    went_live: 90,
    limited_update: 85,
    field_update: 75,
    ean_unlocked: 65,
    new_extra_data: 55
  };

  function kickTelegramDrain() {
    if (tgDrainingPromise || isInitialBaseline) return;
    if (!DRY_RUN && (!TG_BOT_TOKEN || !TG_CHAT_ID)) return;
    tgDrainingPromise = (async () => {
      while (liveTgQueue.length > 0) {
        const ev = liveTgQueue.shift();
        try {
          const { caption, imgUrl } = formatAlertCard(ev);
          if (imgUrl) {
            await sendTelegramPhotoCard(imgUrl, caption);
          } else {
            await sendTelegramText(caption, true);
          }
        } catch (e) {
          console.error(`[TG-LIVE] Failed to send SKU ${ev.rec?.sku}:`, e?.message || e);
        }
      }
      tgDrainingPromise = null;
    })();
  }

  async function drainTelegramQueue() {
    while (liveTgQueue.length > 0 || tgDrainingPromise) {
      kickTelegramDrain();
      if (tgDrainingPromise) await tgDrainingPromise;
    }
  }

  function registerAlert(sku, type, rec, notes) {
    const cleanNotes = Array.isArray(notes) ? notes.filter(Boolean) : [];
    const prev = alertsMap.get(sku);
    if (!prev) {
      alertsMap.set(sku, { type, rec, notes: [...cleanNotes] });
    } else {
      const mergedNotes = Array.from(new Set([...prev.notes, ...cleanNotes]));
      const bestType = (PRIORITY[type] || 0) > (PRIORITY[prev.type] || 0) ? type : prev.type;
      alertsMap.set(sku, { type: bestType, rec, notes: mergedNotes });
    }

    if (isInitialBaseline) return;

    let alreadySent = sentNotesBySku.get(sku);
    if (!alreadySent) {
      alreadySent = new Set();
      sentNotesBySku.set(sku, alreadySent);
    }
    const freshNotes = cleanNotes.filter((n) => !alreadySent.has(n));
    if (freshNotes.length === 0) return;
    for (const n of freshNotes) alreadySent.add(n);

    const recSnap = {
      ...rec,
      images: Array.isArray(rec.images) ? [...rec.images] : [],
      eanSources: Array.isArray(rec.eanSources) ? [...rec.eanSources] : [],
      eanLinks: rec.eanLinks ? { ...rec.eanLinks } : {}
    };

    // Push to Cloudflare Worker KV immediately so /day, /week, /photos see it within 1 second (no waiting for git push!)
    pushLiveEventToWorker(sku, type, recSnap, freshNotes);

    if (liveSentCount < MAX_INDIVIDUAL_ALERTS) {
      liveSentCount++;
      liveTgQueue.push({ type, rec: recSnap, notes: freshNotes });
      kickTelegramDrain();
    } else {
      overflowAlerts.push({ type, rec: recSnap, notes: freshNotes });
    }
  }

  // ---------- STAGE 1: Bulk External EAN Databases (Palletfly, Heo, KnihyDobrovsky, IBS) ----------
  const eanStats = { pf: 0, heo: 0, ew: 0, kd: 0, ibs: 0 };
  if (!SKIP_EAN) {
    console.log("[STAGE 1] Polling bulk external EAN databases (Palletfly, Heo, KnihyDobrovsky, IBS)...");
    const [pf, heo, kd, ibs] = await Promise.all([
      fetchPalletfly(eanDict, isInitialBaseline),
      fetchHeo(eanDict, isInitialBaseline),
      fetchKnihyDobrovsky(eanDict),
      fetchIbsAlgolia(eanDict)
    ]);
    eanStats.pf = pf;
    eanStats.heo = heo;
    eanStats.kd = kd;
    eanStats.ibs = ibs;
    console.log(`[STAGE 1] Done: Palletfly=${pf}, Heo=${heo}, KnihyDobrovsky=${kd}, IBS=${ibs}, DictSize=${eanDict.size}`);

    // Apply fresh EAN dict to existing DB 404 items to detect newly decoded names/photos/ETA
    for (const r of itemsMap.values()) {
      if (!isDb404Kind(r.kind) || r.kind === "went_live") continue;
      const upc = r.upc || calcUPC(r.sku);
      const entry = upc ? eanDict.get(upc) : null;
      if (!entry) continue;
      const res = applyEanEntryToRecord(r, entry);
      if (res.changed && !isInitialBaseline) {
        registerAlert(r.sku, "ean_unlocked", r, res.notes);
      }
    }
  }

  // ---------- STAGE 2: Funko.com Full Scan (RANGE_START..RANGE_END) ----------
  const sitemapSet = await fetchSitemapLiveSet();

  // Build full coverage queue [RANGE_START..RANGE_END] ordered by leak-hunting priority:
  // Tier 1: Hot tracked 404s without Funko photos (404_extra_data, Limited, EAN-decoded) + B2B EAN SKUs
  // Tier 2: Active release zone 96500..102500 (newest first -> catches brand-new waves quickly)
  // Tier 3: Older archive 91000..96499 (newest first) + far-future headroom 102501..103000
  const tier1Hot = [];
  const tier2Fresh = [];
  const tier3Archive = [];
  const tier3Future = [];
  const inQueue = new Set();

  const canScanSku = (sku) => {
    if (sku < RANGE_START || sku > RANGE_END) return false;
    if (inQueue.has(sku)) return false;
    const prev = itemsMap.get(sku);
    const wasTracked404 = Boolean(prev && isDb404Kind(prev.kind) && !prev.online);
    if (sitemapSet.has(sku) && !wasTracked404) return false;
    if (prev && prev.kind === "already_live") return false;
    return true;
  };

  // Tier 1a: Any SKU present in the 5 B2B EAN databases within range (highest likelihood of imminent glams)
  const b2bSkus = [];
  for (const upc of eanDict.keys()) {
    const sku = upcToFunkoSku(upc);
    if (sku && canScanSku(sku)) {
      b2bSkus.push(sku);
      inQueue.add(sku);
    }
  }
  b2bSkus.sort((a, b) => b - a);
  tier1Hot.push(...b2bSkus);

  // Tier 1b: Tracked 404 + Data / Limited / EAN-decoded items without Funko photos yet
  const hotTracked = [];
  for (let sku = RANGE_END; sku >= RANGE_START; sku--) {
    if (!canScanSku(sku)) continue;
    const prev = itemsMap.get(sku);
    if (prev && isDb404Kind(prev.kind) && !prev.hasPhotos && (prev.kind === "404_extra_data" || prev.isLimited || prev.eanDecoded)) {
      hotTracked.push(sku);
      inQueue.add(sku);
    }
  }
  tier1Hot.push(...hotTracked);

  // Tier 2 & Tier 3: All remaining SKUs across the entire [RANGE_START..RANGE_END]
  const freshLo = Math.max(RANGE_START, 96500);
  const freshHi = Math.min(RANGE_END, 102500);
  for (let sku = freshHi; sku >= freshLo; sku--) {
    if (!canScanSku(sku)) continue;
    tier2Fresh.push(sku);
    inQueue.add(sku);
  }
  for (let sku = Math.min(RANGE_END, freshLo - 1); sku >= RANGE_START; sku--) {
    if (!canScanSku(sku)) continue;
    tier3Archive.push(sku);
    inQueue.add(sku);
  }
  for (let sku = Math.max(RANGE_START, freshHi + 1); sku <= RANGE_END; sku++) {
    if (!canScanSku(sku)) continue;
    tier3Future.push(sku);
    inQueue.add(sku);
  }

  const queue = [...tier1Hot, ...tier2Fresh, ...tier3Archive, ...tier3Future];
  console.log(
    `[STAGE 2] Prioritized Funko queue: ${queue.length} SKUs (Tier1 hot=${tier1Hot.length}, Tier2 96500-102500=${tier2Fresh.length}, Tier3 archive=${tier3Archive.length}, future=${tier3Future.length}; sitemap skipped ${sitemapSet.size})`
  );

  let currentStaggerSec = BASE_STAGGER_SEC;
  let warmedUp = true;
  let nextLaunchSlot = Date.now();
  let cooldownPromise = null;
  let consecutiveCooldowns = 0;
  let consecutive403 = 0;
  let cleanStreak = 0;
  let scannedCount = 0;
  let total429s = 0;
  let abortedBy403 = false;
  let stoppedByDeadline = false;

  async function acquireSlot() {
    const now = Date.now();
    const waitMs = Math.max(0, nextLaunchSlot - now);
    const stepMs = Math.round(currentStaggerSec * 1000) + Math.floor(Math.random() * 20);
    nextLaunchSlot = Math.max(now, nextLaunchSlot) + stepMs;
    if (waitMs > 0) await sleep(waitMs);
  }

  async function handleBackoff(status, retryAfterStr) {
    if (cooldownPromise) {
      await cooldownPromise;
      return;
    }
    consecutiveCooldowns++;
    cleanStreak = 0;

    if (status === 403) {
      consecutive403++;
      if (consecutive403 >= 6) {
        abortedBy403 = true;
        console.error("[FUNKO] Repeated HTTP 403 from Cloudflare — stopping Funko scan cleanly.");
        return;
      }
    } else {
      total429s++;
      warmedUp = true;
      // Gently step up to ride cleanly below Funko's ~33-35 SKU/min datacenter ceiling without repeated 429 pauses
      currentStaggerSec = Math.min(2.25, +(currentStaggerSec * 1.12 + 0.08).toFixed(2));
    }

    const parsedRetry = parseInt(retryAfterStr, 10);
    const waitSec =
      status === 403
        ? Math.min(30, 5 * consecutive403)
        : !Number.isNaN(parsedRetry) && parsedRetry > 0
        ? Math.min(90, Math.max(12, parsedRetry))
        : consecutiveCooldowns === 1
        ? 20
        : consecutiveCooldowns === 2
        ? 40
        : 65;

    console.log(`[BACKOFF] HTTP ${status} -> waiting ${waitSec}s (step=${currentStaggerSec.toFixed(2)}s)`);
    cooldownPromise = (async () => {
      await sleep(waitSec * 1000);
      nextLaunchSlot = Date.now() + 400;
      cooldownPromise = null;
    })();
    await cooldownPromise;
  }

  let lastLogAt = Date.now();
  let lastCheckpointAt = Date.now();
  let signalStopRequested = false;

  function buildCurrentHistoryEntries() {
    if (isInitialBaseline) return [];
    const nowIso = new Date().toISOString();
    const entries = [];
    for (const [sku, ev] of alertsMap.entries()) {
      const r = ev.rec;
      entries.push({
        ts: nowIso,
        sku,
        type: ev.type,
        title: r.name || r.eanName || r.series || `SKU ${sku}`,
        name: r.name || "",
        eanName: r.eanName || "",
        boxNumber: r.boxNumber || r.eanBoxNumber || "",
        price: r.priceFormatted && r.priceFormatted !== "—" ? r.priceFormatted : r.eanEurPrice || r.eanWholesaleUsd || "",
        series: r.series || "",
        license: r.license || "",
        isLimited: Boolean(r.isLimited),
        pieceCount: r.loyaltyExclusivePieceCount || null,
        notes: ev.notes || [],
        imgUrl: r.hasPhotos ? r.images[0] : r.eanImageUrl || "",
        photoCount: r.photoCount || 0,
        eanSources: r.eanSources || [],
        eanEta: r.eanExactEta || "",
        pdpLink: r.pdpLink || `${FUNKO_ORIGIN}/${sku}.html`
      });
    }
    for (const r of plainStubsFound) {
      entries.push({
        ts: nowIso,
        sku: r.sku,
        type: "new_plain_stub",
        title: r.series || `SKU ${r.sku}`,
        series: r.series || "",
        notes: ["Новая пустая 404-заглушка (только серия)"]
      });
    }
    return entries;
  }

  function flushCheckpointToDisk(reason = "checkpoint") {
    if (DRY_RUN) return;
    let cDb404 = 0, cPhotos = 0, cExtra = 0, cPlain = 0, cLim = 0, cEan = 0;
    for (const r of itemsMap.values()) {
      if (!isDb404Kind(r.kind)) continue;
      cDb404++;
      if (r.kind === "404_leak_photo") cPhotos++;
      else if (r.kind === "404_extra_data") cExtra++;
      else if (r.kind === "404_plain") cPlain++;
      if (r.isLimited) cLim++;
      if (r.eanDecoded) cEan++;
    }
    const snapSummary = {
      finishedAt: new Date().toISOString(),
      finishedAtKzt: formatKztTime(),
      durationMin: Math.max(1, Math.round((Date.now() - RUN_STARTED_AT) / 60000)),
      partialReason: reason,
      isInitialBaseline,
      range: [RANGE_START, RANGE_END],
      scannedFunkoSkus: scannedCount,
      total429s,
      abortedBy403,
      stoppedByDeadline,
      eanStats,
      dbTotals: {
        db404: cDb404,
        withPhotos: cPhotos,
        withExtra: cExtra,
        plainOnly: cPlain,
        limitedCount: cLim,
        eanDecodedCount: cEan,
        eanDictSize: eanDict.size
      },
      alertsSentCount: alertsMap.size,
      newPlainStubsCount: plainStubsFound.length
    };
    saveState(itemsMap, eanDict, snapSummary);
    if (!isInitialBaseline) {
      saveHistoryEvents(prevHistoryEvents, buildCurrentHistoryEntries());
    } else if (!fs.existsSync(HISTORY_FILE)) {
      saveHistoryEvents([], []);
    }
  }

  const onStopSignal = (sig) => {
    if (signalStopRequested) return;
    signalStopRequested = true;
    console.log(`[SIGNAL] Received ${sig} — flushing database & history checkpoint to disk before exit...`);
    try {
      flushCheckpointToDisk(`signal_${sig}`);
    } catch (e) {
      console.error("[SIGNAL] Checkpoint flush failed:", e.message);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => onStopSignal("SIGINT"));
  process.on("SIGTERM", () => onStopSignal("SIGTERM"));

  const skuRetries = new Map();
  async function worker() {
    while (!abortedBy403 && !stoppedByDeadline && !signalStopRequested) {
      if (Date.now() >= DEADLINE_MS) {
        stoppedByDeadline = true;
        break;
      }
      if (cooldownPromise) await cooldownPromise;
      if (abortedBy403 || stoppedByDeadline) break;

      const sku = queue.shift();
      if (sku === undefined) break;

      await acquireSlot();
      if (cooldownPromise) await cooldownPromise;
      if (abortedBy403 || stoppedByDeadline) {
        queue.unshift(sku);
        break;
      }

      try {
        const r = await fetchWithTimeout(
          `${FUNKO_ORIGIN}/on/demandware.store/${SITE_PATH}/Product-Variation?pid=${sku}`,
          { headers: { Accept: "application/json", "Accept-Language": "en-US,en;q=0.9" } },
          15000
        );

        if (r.status === 429 || r.status === 403) {
          queue.unshift(sku);
          await handleBackoff(r.status, r.headers.get("retry-after") || "");
          continue;
        }

        if (r.status === 502 || r.status === 503 || r.status === 504) {
          const tries = (skuRetries.get(sku) || 0) + 1;
          if (tries <= 3) {
            skuRetries.set(sku, tries);
            queue.unshift(sku);
            await sleep(2000 * tries);
            continue;
          }
        }

        consecutiveCooldowns = 0;
        consecutive403 = 0;
        cleanStreak++;

        if (!warmedUp && cleanStreak >= 12) {
          warmedUp = true;
          currentStaggerSec = BASE_STAGGER_SEC;
          cleanStreak = 0;
        } else if (warmedUp && currentStaggerSec > BASE_STAGGER_SEC && cleanStreak >= 80) {
          currentStaggerSec = Math.max(BASE_STAGGER_SEC, +(currentStaggerSec * 0.94).toFixed(2));
          cleanStreak = 0;
        }

        const body = await r.text();
        let data = null;
        try {
          data = JSON.parse(body);
        } catch (_) {}

        const prevRec = itemsMap.get(sku);
        const { rec, diffs, isNew404 } = parseSkuResponse(sku, r.status, data, sitemapSet.has(sku), prevRec, eanDict);
        itemsMap.set(sku, rec);
        scannedCount++;

        if (!isInitialBaseline && isDb404Kind(rec.kind)) {
          const notes = diffs.map((d) => d.summary);
          if (rec.wentLiveFrom404) {
            registerAlert(sku, "went_live", rec, notes.length ? notes : ["Карточка опубликована на funko.com"]);
          } else if (isNew404) {
            if (rec.hasPhotos) {
              registerAlert(sku, "new_photo_leak", rec, [`Новая скрытая карточка с фото (${rec.photoCount} шт.)`]);
            } else if (rec.isLimited) {
              registerAlert(sku, "limited_update", rec, ["Новая скрытая лимитка"]);
            } else if (rec.kind === "404_extra_data") {
              registerAlert(sku, "new_extra_data", rec, ["Новая 404-карточка с данными"]);
            } else {
              plainStubsFound.push(rec);
            }
          } else if (diffs.length > 0) {
            const gotPhotos = diffs.some((d) => d.field === "Фото Funko");
            const gotLimited = diffs.some((d) => d.field === "Тираж" || d.field === "Лимитка");
            const type = gotPhotos ? "got_photos" : gotLimited ? "limited_update" : "field_update";
            registerAlert(sku, type, rec, notes);
          }
        }

        const now = Date.now();
        if (now - lastLogAt >= 20000) {
          lastLogAt = now;
          const elapsedMin = Math.max(0.1, (now - RUN_STARTED_AT) / 60000);
          const rate = Math.round(scannedCount / elapsedMin);
          console.log(
            `[PROGRESS] Scanned ${scannedCount} (left ${queue.length}) | ${rate} SKU/min | step=${currentStaggerSec.toFixed(2)}s | 429s=${total429s} | alerts=${alertsMap.size}`
          );
        }
        if (!DRY_RUN && now - lastCheckpointAt >= 3 * 60 * 1000) {
          lastCheckpointAt = now;
          flushCheckpointToDisk("periodic_3m");
        }
      } catch (e) {
        const tries = (skuRetries.get(sku) || 0) + 1;
        if (tries <= 3) {
          skuRetries.set(sku, tries);
          queue.unshift(sku);
          await sleep(2000 * tries);
        } else {
          console.warn(`[WARN] SKU ${sku} failed after 3 network retries: ${e?.message || e}`);
        }
      }
    }
  }

  const workers = [];
  for (let w = 0; w < WORKER_COUNT; w++) workers.push(worker());
  await Promise.all(workers);

  // ---------- STAGE 2.5: Elbenwald 10-digit UPC Prefix Scan on Unnamed 404 + Data ----------
  if (!SKIP_EAN && Date.now() < DEADLINE_MS) {
    console.log("[STAGE 2.5] Checking Elbenwald 10-digit UPC prefixes for unnamed 404 cards...");
    eanStats.ew = await fetchElbenwaldPrefixes(eanDict, itemsMap);
    console.log(`[STAGE 2.5] Elbenwald matched ${eanStats.ew} product(s)`);
    for (const r of itemsMap.values()) {
      if (!isDb404Kind(r.kind) || r.kind === "went_live") continue;
      const upc = r.upc || calcUPC(r.sku);
      const entry = upc ? eanDict.get(upc) : null;
      if (!entry) continue;
      const res = applyEanEntryToRecord(r, entry);
      if (res.changed && !isInitialBaseline) {
        registerAlert(r.sku, "ean_unlocked", r, res.notes);
      }
    }
  }

  // ---------- STAGE 3: Compute Stats & Save State ----------
  let db404 = 0;
  let withPhotos = 0;
  let withExtra = 0;
  let plainOnly = 0;
  let limitedCount = 0;
  let eanDecodedCount = 0;

  for (const r of itemsMap.values()) {
    if (!isDb404Kind(r.kind)) continue;
    db404++;
    if (r.kind === "404_leak_photo") withPhotos++;
    else if (r.kind === "404_extra_data") withExtra++;
    else if (r.kind === "404_plain") plainOnly++;
    if (r.isLimited) limitedCount++;
    if (r.eanDecoded) eanDecodedCount++;
  }

  const durationMin = Math.max(1, Math.round((Date.now() - RUN_STARTED_AT) / 60000));
  const summaryObj = {
    finishedAt: new Date().toISOString(),
    finishedAtKzt: formatKztTime(),
    durationMin,
    isInitialBaseline,
    range: [RANGE_START, RANGE_END],
    scannedFunkoSkus: scannedCount,
    total429s,
    abortedBy403,
    stoppedByDeadline,
    eanStats,
    dbTotals: {
      db404,
      withPhotos,
      withExtra,
      plainOnly,
      limitedCount,
      eanDecodedCount,
      eanDictSize: eanDict.size
    },
    alertsSentCount: alertsMap.size,
    newPlainStubsCount: plainStubsFound.length
  };

  if (!DRY_RUN) {
    saveState(itemsMap, eanDict, summaryObj);
    if (!isInitialBaseline) {
      saveHistoryEvents(prevHistoryEvents, buildCurrentHistoryEntries());
    } else if (!fs.existsSync(HISTORY_FILE)) {
      saveHistoryEvents([], []);
    }
  } else {
    console.log("[DRY-RUN] Summary:", JSON.stringify(summaryObj, null, 2));
  }

  // ---------- STAGE 4: Finish Real-Time Telegram Queue & Send End-of-Run Summary ----------
  await drainTelegramQueue();

  if (!TG_BOT_TOKEN || activeRecipients.size === 0) {
    console.log("[TG] Skipping Telegram delivery (TG_BOT_TOKEN / recipients not set).");
    return;
  }

  if (isInitialBaseline) {
    const lines = [
      `<b>ПЕРВИЧНАЯ БАЗА СОБРАНА (${RANGE_START}–${RANGE_END})</b>`,
      `Время: ${escHtml(formatKztTime())} (${durationMin} мин)`,
      "",
      `Проверено SKU на Funko: <b>${scannedCount}</b>`,
      `Всего 404 в базе: <b>${db404}</b>`,
      `- С фото на Funko: <b>${withPhotos}</b>`,
      `- С данными (без фото): <b>${withExtra}</b>`,
      `- Только серия: <b>${plainOnly}</b>`,
      `- Лимитки: <b>${limitedCount}</b>`,
      `- Расшифровано по 5 EAN-базам: <b>${eanDecodedCount}</b>`,
      "",
      `Словарь EAN-баз: <b>${eanDict.size}</b> шт. (Heo: ${eanStats.heo}, Palletfly: ${eanStats.pf}, Elbenwald: ${eanStats.ew}, KnihyDobrovsky: ${eanStats.kd}, IBS: ${eanStats.ibs})`,
      "",
      "Чтобы не заваливать чат старыми карточками, при первом запуске они сохранены тихо. Начиная со следующего запуска по расписанию (05:07, 12:33, 22:07 KZT) бот будет присылать каждое изменение сразу же в реальном времени."
    ];
    if (abortedBy403) lines.push("\nВнимание: Funko временно вернул HTTP 403, часть диапазона пропущена.");
    await sendTelegramText(lines.join("\n"));
    return;
  }

  // Individual cards were already delivered immediately during scanning; send overflow & bare-stub digests if any
  if (overflowAlerts.length > 0) {
    await sendTelegramText(formatOverflowDigest(overflowAlerts), true);
  }

  if (plainStubsFound.length > 0) {
    await sendTelegramText(formatPlainStubsDigest(plainStubsFound), true);
  }

  // Always send a clean end-of-run summary so you know the scheduled run finished
  const reportLines = [
    `<b>ПРОВЕРКА FUNKO ЗАВЕРШЕНА (${RANGE_START}–${RANGE_END})</b>`,
    `Завершено: ${escHtml(formatKztTime())} (${durationMin} мин)`,
    `Проверено SKU: <b>${scannedCount}</b> | Пауз 429: ${total429s}`,
    `5 EAN-баз: Heo ${eanStats.heo} | PF ${eanStats.pf} | EW ${eanStats.ew} | KD ${eanStats.kd} | IBS ${eanStats.ibs}`,
    "",
    alertsMap.size > 0 || plainStubsFound.length > 0
      ? `<b>Найдено нового:</b> важных карточек/обновлений — <b>${alertsMap.size}</b> (отправлены сразу), пустых заглушек (только серия) — <b>${plainStubsFound.length}</b>.`
      : "Новых сливов и изменений за этот проход нет.",
    `Всего в базе: <b>${db404}</b> (с фото: ${withPhotos}, с данными: ${withExtra}, по EAN: ${eanDecodedCount}).`
  ];
  if (abortedBy403) reportLines.push("Внимание: Funko временно вернул HTTP 403.");
  if (stoppedByDeadline) reportLines.push(`Внимание: достигнут лимит времени (${MAX_RUNTIME_MIN} мин), прогресс сохранён.`);

  await sendTelegramText(reportLines.join("\n"), true);
  console.log(`[DONE] Run finished in ${durationMin}m. Alerts=${alertsMap.size} (liveSent=${liveSentCount}), PlainStubs=${plainStubsFound.length}`);
}

main().catch(async (err) => {
  console.error("[FATAL]", err);
  try {
    if (TG_BOT_TOKEN && ADMIN_CHAT_ID && !DRY_RUN) {
      await sendTelegramText(
        `<b>ОШИБКА АВТО-СКАНЕРА FUNKO</b>\nВремя: ${escHtml(formatKztTime())}\nОшибка: <code>${escHtml(err?.message || String(err))}</code>`,
        true,
        { adminOnly: true }
      );
      try {
        fs.writeFileSync("/tmp/funko_tg_err_sent", "1");
      } catch (_) {}
    }
  } catch (_) {}
  process.exit(1);
});
