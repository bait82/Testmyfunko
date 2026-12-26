#!/usr/bin/env node
/**
 * Funko 404 Leak & Stock Autonomous Parallel Scanner (v2.0 — 10 Equal Shards + Shard 11 Imminent Photos + 5 EAN DBs)
 * Zero external dependencies — Node.js 20/22 built-ins only.
 *
 * Execution Modes (RUN_MODE):
 *   - "prepare" : Loads state.json.gz, sends 1 Start alert, polls 4 bulk EAN DBs, fetches sitemap,
 *                 builds 100% disjoint 11-worker SKU plan (10 equal shards over 91000..105000 + Shard 11 named-without-photos).
 *   - "shard"   : Scans ONLY assigned disjoint SKUs for SHARD_ID (1..11), runs Elbenwald prefix check for its own SKUs,
 *                 streams live alerts with multi-photo albums (sendMediaGroup), holds box-only changes for final summary,
 *                 writes periodic checkpoints & final shard artifact.
 *   - "merge"   : Merges all 11 shard artifacts into state.json.gz & history.json without conflicts,
 *                 sends consolidated Box-Only changes summary + 1 Final Completion Report.
 *   - Shards 12..14 (EU_SHARDS=3) check "hot" SKUs on Funko Europe and only ever write the separate rec.eu block.
 *   - "single"  : Standalone single-process mode (for local testing / small ranges).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import dns from "node:dns";
import net from "node:net";
import { checkPromotions } from "./promos.mjs";

// Fix Node 22 + GitHub Actions Azure IPv6 blackhole on api.telegram.org
dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

// ===================== CONFIGURATION =====================
const FUNKO_ORIGIN = "https://funko.com";
const SITE_PATH = process.env.FUNKO_SITE_PATH || "Sites-FunkoUS-Site/en_US";
const EU_SITE_PATH = process.env.FUNKO_EU_SITE_PATH || "Sites-FunkoEU-Site/en_GB";
const EU_SHARDS = Math.max(0, Math.floor(Number(process.env.EU_SHARDS ?? 0)) || 0); // set in the workflow; 0 = Europe is off
const RUN_MODE = (process.env.RUN_MODE || "single").trim().toLowerCase(); // prepare | shard | merge | single
const SHARD_ID = Number(process.env.SHARD_ID || 0);
const TOTAL_RANGE_SHARDS = Math.max(1, Number(process.env.TOTAL_RANGE_SHARDS || 10));

const RANGE_START = Number(process.env.RANGE_START || 91000);
const RANGE_END = Number(process.env.RANGE_END || 105000);
const WORKER_COUNT = Math.min(8, Math.max(1, Number(process.env.WORKER_COUNT || 2)));
const BASE_STAGGER_SEC = Math.max(0.1, Number(process.env.BASE_STAGGER_SEC || 1.65));
const MAX_RUNTIME_MIN = Math.max(5, Number(process.env.MAX_RUNTIME_MIN || 150));
const MAX_INDIVIDUAL_ALERTS = Math.max(5, Number(process.env.MAX_INDIVIDUAL_ALERTS || 120));
const MAX_HIGH_PRIORITY_ALERTS = Math.max(MAX_INDIVIDUAL_ALERTS, Number(process.env.MAX_HIGH_PRIORITY_ALERTS || 260));
const MAX_PLAIN_PER_SERIES = Math.max(2, Number(process.env.MAX_PLAIN_PER_SERIES || 30));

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
const PROMO_FILE = path.join(DATA_DIR, "promo-state.json");
const EXTENSION_IMPORT_FILE = path.join(DATA_DIR, "import-from-extension.json");
const DOBRE_KNIHY_FILE = path.join(DATA_DIR, "dobre-knihy-ean.json");

const BUNDLE_DIR = path.resolve(process.env.BUNDLE_DIR || "_scanner_bundle");
const SHARDS_DIR = path.resolve(process.env.SHARDS_DIR || "_scanner_shards");
const SHARD_OUT_FILE = process.env.SHARD_OUT_FILE
  ? path.resolve(process.env.SHARD_OUT_FILE)
  : path.join(SHARDS_DIR, `shard-${SHARD_ID}.json.gz`);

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
  return String(s || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanFunkoOfficialName(raw) {
  let s = normCleanText(decodeHtmlEntities(raw || ""));
  if (!s) return "";
  // Strip SFCC page-title suffix like " | Funko" or "| Funko.com"
  s = s.replace(/\s*\|\s*Funko(?:\.com)?\s*$/i, "").trim();
  s = s.replace(/^[\|\-–—:]+\s*/, "").replace(/\s*[\|\-–—:]+$/, "").trim();
  if (s.length < 2) return "";
  if (/^(?:funko(?:\.com)?|null|undefined|n\/a|tbd|none)$/i.test(s)) return "";
  return s;
}

export function isInternalFunkoStaffNote(raw) {
  const s = normCleanText(raw || "");
  if (!s) return false;
  return /^(?:vaulting\s+for\b|do\s+not\s+reactivate\b|item\s+is\s+on\s+20\d\d\s+q[1-4]\s+vault)/i.test(s) ||
    /\bvault(?:ed|ing)\s+list\b/i.test(s) ||
    /\bdo\s+not\s+publish\b|\blicense\s+lock\b/i.test(s);
}

export function extractNameFromShortDescription(rawShortDesc) {
  const plain = htmlToPlainText(rawShortDesc || "");
  if (!plain || plain.includes("\n")) return "";
  const s = cleanFunkoOfficialName(plain);
  if (!s || s.length < 4 || s.length > 120) return "";
  if (isInternalFunkoStaffNote(s)) return "";
  // Reject prose descriptions / multi-sentence copy
  if (/\.\s+[A-Z]/.test(s) || /^(?:collect|add|bring|join|celebrate|expand|welcome|complete|vinyl\s+figure\s+is|an?\s+)/i.test(s)) {
    return "";
  }
  // Accept ONLY clear Funko product-line title patterns (e.g. "Pop! Ahsoka Tano (Peridea) (Glow)", "Pop! & Buddy ...", "Bitty Pop! ...")
  if (
    /^(?:pop!|bitty\s+pop!|pocket\s+pop!|super\s+pop!|jumbo\s+pop!|deluxe\s+pop!|mystery\s+(?:mini|bitty\s+pop!?|pop!?)|vinyl\s+(?:soda|gold)|funko\s+(?:soda|gold|plush|fusion|pop!?|bitty)|loungefly|plush\b|keychain\b|advent\s+calendar|countdown\s+calendar)/i.test(
      s
    )
  ) {
    return s;
  }
  return "";
}

const DESC_CATEGORY_STOP_RE =
  /^pop!\s*(?:animation|games|movies|television|tv|books|comics|marvel|disney|anime|rocks|sports|vinyl|protector|collectibles?|figures?|lineup|set|moment|premium|deluxe|super|jumbo|rides?|nooks?|covers?|plus|bitty)\s*$/i;

export function extractMetadataFromLongDescription(rawDesc) {
  const result = { nameHint: "", pieceCount: null, limitedTier: "", retailerName: "" };
  const plain = htmlToPlainText(rawDesc || "");
  if (!plain || isInternalFunkoStaffNote(plain)) return result;

  // 1. Exact piece count & Limited Edition tier inside Funko prose:
  //    e.g. "Only 750 of this Limited Edition – GRAIL collectible were made!"
  const leMatch = plain.match(
    /\bonly\s+([\d,]{2,7})\s+of\s+this\s+limited\s+edition\s*[–—-]\s*([a-z]+)\s+collectible\s+were\s+made/i
  );
  if (leMatch) {
    const pcs = Number(leMatch[1].replace(/,/g, ""));
    if (pcs > 0 && pcs <= 50000) result.pieceCount = pcs;
    const tierRaw = leMatch[2].toLowerCase();
    const tierMap = {
      grail: "Grail LE",
      legendary: "Legendary LE",
      royalty: "Royalty LE",
      mythic: "Mythic LE",
      ultimate: "Ultimate LE",
      ultra: "Ultra LE",
      elite: "Elite LE",
      supreme: "Supreme LE"
    };
    result.limitedTier = tierMap[tierRaw] || `${leMatch[2][0].toUpperCase()}${leMatch[2].slice(1).toLowerCase()} LE`;
  }

  // 2. Retailer exclusive mention: "Find more Funko products at Amazon."
  const retMatch = plain.match(/Find\s+more\s+Funko\s+products\s+at\s+([A-Za-z0-9 &'.-]+?)\./i);
  if (retMatch) {
    const ret = normCleanText(retMatch[1]);
    if (ret && ret.length <= 40 && !/^funko$/i.test(ret)) result.retailerName = ret;
  }

  // 3. Clean product / character name hint from prose
  const cleanPhrase = (s) =>
    normCleanText(
      String(s || "")
        .replace(/[™®]/g, "")
        .replace(/\bPOP!/g, "Pop!")
        .replace(/\s+(?:is|are|has|was|will|to|when|as|for|from|into|directly|a\s+place|with\s+(?:his|her|their)\s+fellow|in\s+your|off\s+the)\b[\s\S]*$/i, "")
        .replace(/[,;:\-–—\s]+$/, "")
    );

  // 3a. Multi-character 3-pack / 2-pack: "POP! Rhysand™, POP! Cassian, and POP! Azriel!"
  const threePackM = plain.match(/\bPOP!\s+([A-Z][^!?.]{1,30}),\s*POP!\s+([A-Z][^!?.]{1,30}),?\s+and\s+POP!\s+([A-Z][^!?.]{1,30})/i);
  if (threePackM) {
    const names = [threePackM[1], threePackM[2], threePackM[3]].map((x) => cleanPhrase(x));
    const packSuffix = /\b3-?pack\b/i.test(plain) ? " (3-Pack)" : "";
    result.nameHint = `Pop! ${names[0]}, ${names[1]} & ${names[2]}${packSuffix}`;
    return result;
  }

  // 3b. POP! Moment: "POP! Moment Feyre™ and Rhysand™"
  const momentM = plain.match(/\b(POP!\s+Moment\s+[A-Z0-9][^!?.]{2,65})/i);
  if (momentM) {
    const cleaned = cleanPhrase(momentM[1]);
    if (cleaned.length >= 12) {
      result.nameHint = cleaned;
      return result;
    }
  }

  // 3c. Standard POP! / POP! Premium / POP! Deluxe / Bitty POP! mention
  const popRe = /\b((?:Bitty\s+)?POP!(?:\s+(?:Premium|Deluxe|Super|Jumbo|Ride|Plus|Mystery|&\s*Buddy))?\s+[A-Z0-9][^!?.;\n]{1,65})/gi;
  let pm;
  while ((pm = popRe.exec(plain)) !== null) {
    const rawCand = pm[1];
    const cand = cleanPhrase(rawCand);
    if (!cand || cand.length < 7) continue;
    if (DESC_CATEGORY_STOP_RE.test(cand)) continue;
    if (/^pop!\s*(?:animation|games|movies|television|books|comics|marvel|disney)\s+(?:collection|lineup|set)\b/i.test(cand)) continue;
    if (/^pop!\s*(?:collectibles?|figures?|protector)\b/i.test(cand)) continue;

    // Check immediate prefix right before POP! for Glow-in-the-Dark / Flocked modifiers
    const beforeCtx = plain.slice(Math.max(0, pm.index - 45), pm.index);
    let finalName = cand;
    if (/glow[- ]in[- ]the[- ]dark/i.test(beforeCtx) && !/glow/i.test(finalName)) {
      finalName += " (Glow-in-the-Dark)";
    }
    if (/\bflocked\b/i.test(beforeCtx) && !/flocked/i.test(finalName)) {
      finalName += " (Flocked)";
    }
    result.nameHint = finalName;
    return result;
  }

  // 3d. Non-Pop specialty items like "Disney Pixar Mini Glitter Globes!" or "Mini XL Sauron"
  const plainNoTm = plain.replace(/[™®]/g, "");
  const globeM = plainNoTm.match(/\bwith\s+(?:exclusive\s+)?([A-Z][A-Za-z0-9 '&:-]{2,50}?\s+Mini\s+Glitter\s+Globes)\b/i);
  if (globeM) {
    result.nameHint = cleanPhrase(globeM[1]);
    return result;
  }
  const miniXlM = plainNoTm.match(/\b(Mini\s+XL\s+[A-Z][A-Za-z0-9 '&-]{2,45})/);
  if (miniXlM) {
    result.nameHint = cleanPhrase(miniXlM[1]);
  }
  return result;
}

function normalizeSeriesKey(s) {
  return normCleanText(s).toLowerCase();
}

function normalizeImgUrl(u) {
  if (!u) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  return FUNKO_ORIGIN + (u.startsWith("/") ? "" : "/") + u;
}

function formatKztTime(date = new Date()) {
  const kzt = new Date(date.getTime() + 5 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(kzt.getUTCDate())}.${pad(kzt.getUTCMonth() + 1)}.${kzt.getUTCFullYear()} ${pad(kzt.getUTCHours())}:${pad(kzt.getUTCMinutes())} KZT`;
}

function calcUPC(sku) {
  const s = String(sku);
  let base = "";
  if (/^\d{5}$/.test(s)) base = "889698" + s;
  else if (/^1\d{5}$/.test(s)) base = "199014" + s.slice(1);
  else return "";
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

function writeGzipJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, zlib.gzipSync(JSON.stringify(obj), { level: 6 }));
}

function readGzipJson(filePath) {
  const raw = zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf8");
  return JSON.parse(raw);
}

function findFilesRecursive(dir, predicate) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...findFilesRecursive(full, predicate));
    else if (predicate(entry.name, full)) results.push(full);
  }
  return results;
}

// ===================== CLASSIFICATION & DIFF =====================
function isDb404Kind(kind) {
  return kind === "404_leak_photo" || kind === "404_extra_data" || kind === "404_plain" || kind === "went_live";
}

/** Funko's explicit "no such SKU" answer — anything else without a product is a temporary failure. */
export function isInvalidProductAnswer(data) {
  return Boolean(data && data.success === false && /invalid product/i.test(String(data.message || "")));
}

export function isRegularStoreOrExclusiveFlag(s) {
  const v = normCleanText(s);
  if (!v) return false;
  return /^(?:retail(?:er)?\s+exclusives?|web\s+exclusives?|funko\s+(?:shop\s+)?exclusives?|exclusives?|pre-?order|coming\s+soon|new|in\s+stock|back\s+in\s+stock|sold\s+out)$/i.test(
    v
  );
}

const EAN_LIMITED_TIER_RE =
  /\b(?:ultra|supreme|elite|legendary|grail|royalty)\s+le\b|\blimited\s+edition\b|\b(?:whsl|dtc)\s+le\b/i;

export function extractEanLimitedTier(text) {
  const s = normCleanText(text || "");
  if (!s) return "";
  if (/\b(?:grail)\s+le\b/i.test(s)) return "Grail LE";
  if (/\b(?:legendary)\s+le\b/i.test(s)) return "Legendary LE";
  if (/\b(?:royalty)\s+le\b/i.test(s)) return "Royalty LE";
  if (/\b(?:ultra)\s+le\b/i.test(s)) return "Ultra LE";
  if (/\b(?:elite)\s+le\b/i.test(s)) return "Elite LE";
  if (/\b(?:supreme)\s+le\b/i.test(s)) return "Supreme LE";
  if (/\b(?:whsl|dtc)\s+le\b|\blimited\s+edition\b/i.test(s)) return "Limited Edition";
  return "";
}

function sanitizeLegacyRecordLimited(item) {
  if (!item || typeof item !== "object") return item;
  if (item.name) {
    const cleaned = cleanFunkoOfficialName(item.name);
    if (cleaned !== item.name) item.name = cleaned;
  }
  if (item.description) {
    const descMeta = extractMetadataFromLongDescription(item.description);
    if (!item.name) {
      const fromShort = extractNameFromShortDescription(item.description);
      if (fromShort) {
        item.name = fromShort;
      } else if (!item.eanName && descMeta.nameHint) {
        item.name = descMeta.nameHint;
      }
    }
    if (descMeta.pieceCount && !item.loyaltyExclusivePieceCount) {
      item.loyaltyExclusivePieceCount = descMeta.pieceCount;
      item.isLimited = true;
    }
    if (descMeta.limitedTier && (!item.loyaltyExclusiveFlag || isRegularStoreOrExclusiveFlag(item.loyaltyExclusiveFlag))) {
      item.loyaltyExclusiveFlag = descMeta.limitedTier;
      item.isLimited = true;
    }
    if (descMeta.retailerName && !item.retailerName) {
      item.retailerName = descMeta.retailerName;
    }
  }
  if (isRegularStoreOrExclusiveFlag(item.loyaltyExclusiveFlag)) {
    if (!item.exclusivity && /exclusive/i.test(item.loyaltyExclusiveFlag)) {
      item.exclusivity = normCleanText(item.loyaltyExclusiveFlag);
    }
    item.loyaltyExclusiveFlag = "";
  }
  const eanLimTier = extractEanLimitedTier(item.eanName || "");
  if (eanLimTier) {
    item.isLimited = true;
    if (!item.loyaltyExclusiveFlag) item.loyaltyExclusiveFlag = eanLimTier;
  }
  const hasTruePcs = typeof item.loyaltyExclusivePieceCount === "number" && item.loyaltyExclusivePieceCount > 0;
  const hasTrueTier =
    Boolean(normCleanText(item.loyaltyExclusiveFlag)) ||
    Boolean(eanLimTier) ||
    (/supreme|legendary|grail|ultra|royalty|limited/i.test(item.flag || "") && !isRegularStoreOrExclusiveFlag(item.flag));
  const hasLimSeries = /limited edition/i.test(item.series || "");
  if (
    item.isLimited &&
    !hasTruePcs &&
    !hasTrueTier &&
    !hasLimSeries &&
    (isRegularStoreOrExclusiveFlag(item.flag) || /^retail(?:er)?\s+exclusives?$/i.test(normCleanText(item.exclusivity || "")))
  ) {
    item.isLimited = false;
  }
  return item;
}

function hasMoreThanJustSeries(r) {
  return Boolean(
    normCleanText(r.name) ||
      (r.eanDecoded && normCleanText(r.eanName)) ||
      normCleanText(r.boxNumber) ||
      normCleanText(r.eanBoxNumber) ||
      normCleanText(r.license) ||
      normCleanText(r.sublicense) ||
      normCleanText(r.fandom) ||
      normCleanText(r.category) ||
      normCleanText(r.description) ||
      normCleanText(r.exclusivity) ||
      normCleanText(r.retailerName) ||
      normCleanText(r.flag) ||
      normCleanText(r.dropInfo) ||
      normCleanText(r.preSaleDate) ||
      normCleanText(r.shipDateMsg) ||
      r.isLimited ||
      r.isChase ||
      r.hasOctane5 ||
      r.eanImageUrl
  );
}

function normalizeRecordKind(r) {
  if (!r || r.kind === "already_live" || r.kind === "uncreated_404") return r;
  if (r.wentLiveFrom404) r.kind = "went_live";
  else if (r.hasPhotos) r.kind = "404_leak_photo";
  else if (hasMoreThanJustSeries(r)) r.kind = "404_extra_data";
  else r.kind = "404_plain";
  return r;
}

export function detectRecordUpdates(prev, next) {
  if (!prev || prev.kind === "already_live") return [];
  const diffs = [];
  const fromHtml = Boolean(prev.seededFromHtml);

  if (prev.kind === "uncreated_404" && isDb404Kind(next.kind)) {
    diffs.push({
      field: "Статус",
      before: "не было на сайте",
      after: "появилась скрытая 404-карточка",
      summary: "Появилась новая скрытая карточка в базе Funko"
    });
    return diffs;
  }

  if (!prev.online && next.online) {
    diffs.push({
      field: "Публикация",
      before: "скрыта (404)",
      after: "открыта на сайте",
      summary: "Фигурка вышла в открытый доступ на funko.com"
    });
  }

  const prevImgs = Array.isArray(prev.images) ? prev.images : [];
  const nextImgs = Array.isArray(next.images) ? next.images : [];
  const prevPhotos = prev.photoCount || prevImgs.length;
  const nextPhotos = next.photoCount || nextImgs.length;
  const addedImgUrls = nextImgs.filter((u) => !prevImgs.includes(u));

  if (fromHtml ? prevPhotos === 0 && nextPhotos > 0 : nextPhotos > prevPhotos || addedImgUrls.length > 0) {
    const addedCnt = addedImgUrls.length || Math.max(1, nextPhotos - prevPhotos);
    diffs.push({
      field: "Фото Funko",
      before: prevPhotos ? `${prevPhotos} шт.` : "не было",
      after: `${nextPhotos} шт. (+${addedCnt} новых)`,
      summary: prevPhotos === 0 ? `Загружены официальные фото: ${nextPhotos} шт.` : `Добавлены новые фото: было ${prevPhotos}, стало ${nextPhotos} шт.`
    });
  }

  const prevName = cleanFunkoOfficialName(prev.name);
  const nextName = cleanFunkoOfficialName(next.name);
  const prevEanName = normCleanText(prev.eanName);
  if (prevName !== nextName && nextName) {
    const beforeLabel = prevName
      ? prevName
      : prevEanName
      ? `по EAN: ${prevEanName}`
      : "не было";
    diffs.push({
      field: "Имя",
      before: beforeLabel,
      after: nextName,
      summary: prevName
        ? `Изменилось имя: «${prevName}» -> «${nextName}»`
        : prevEanName
        ? `Появилось официальное имя Funko: «${nextName}» (ранее по EAN: «${prevEanName}»)`
        : `Добавлено официальное имя: «${nextName}»`
    });
  }

  const prevBox = normCleanText(prev.boxNumber);
  const nextBox = normCleanText(next.boxNumber);
  if (prevBox !== nextBox && nextBox) {
    diffs.push({
      field: "Коробка",
      before: prevBox ? `#${prevBox}` : "не было",
      after: `#${nextBox}`,
      summary: prevBox ? `Номер коробки: #${prevBox} -> #${nextBox}` : `Присвоен номер коробки: #${nextBox}`
    });
  }

  const prevPcs = prev.loyaltyExclusivePieceCount || 0;
  const nextPcs = next.loyaltyExclusivePieceCount || 0;
  if (nextPcs !== prevPcs && nextPcs > 0) {
    diffs.push({
      field: "Тираж",
      before: prevPcs ? `${prevPcs.toLocaleString("ru-RU")} шт.` : "не был указан",
      after: `${nextPcs.toLocaleString("ru-RU")} шт.`,
      summary: prevPcs
        ? `Изменился тираж: ${prevPcs.toLocaleString("ru-RU")} -> ${nextPcs.toLocaleString("ru-RU")} шт.`
        : `Указан лимитированный тираж: ${nextPcs.toLocaleString("ru-RU")} шт.`
    });
  }

  if (fromHtml) return diffs;

  const prevLimFlag = !isRegularStoreOrExclusiveFlag(prev.loyaltyExclusiveFlag)
    ? normCleanText(prev.loyaltyExclusiveFlag)
    : "";
  const nextLimFlag = !isRegularStoreOrExclusiveFlag(next.loyaltyExclusiveFlag)
    ? normCleanText(next.loyaltyExclusiveFlag)
    : "";
  if (prevLimFlag !== nextLimFlag && nextLimFlag) {
    diffs.push({
      field: "Лимитка",
      before: prevLimFlag || "обычный выпуск",
      after: nextLimFlag,
      summary: prevLimFlag ? `Ранг лимитки: ${prevLimFlag} -> ${nextLimFlag}` : `Добавлен ранг лимитки: ${nextLimFlag}`
    });
  }

  if (prev.priceValue !== next.priceValue && next.priceValue !== null) {
    diffs.push({
      field: "Цена",
      before: prev.priceFormatted || "не была указана",
      after: next.priceFormatted,
      summary: `Цена: ${prev.priceFormatted || "не была указана"} -> ${next.priceFormatted}`
    });
  }

  const getEffectiveExclusivity = (r) => {
    const direct = normCleanText(r.exclusivity || r.retailerName);
    if (direct) return direct;
    const fl = normCleanText(r.flag);
    return /exclusive/i.test(fl) && !/limited/i.test(fl) ? fl : "";
  };
  const prevExcl = getEffectiveExclusivity(prev);
  const nextExcl = getEffectiveExclusivity(next);
  if (prevExcl !== nextExcl && nextExcl) {
    diffs.push({
      field: "Эксклюзив",
      before: prevExcl || "не был указан",
      after: nextExcl,
      summary: prevExcl ? `Эксклюзивность: ${prevExcl} -> ${nextExcl}` : `Указан эксклюзив: ${nextExcl}`
    });
  }

  const getStoreStatusFlag = (r) => {
    const fl = normCleanText(r.flag);
    if (!fl || /exclusive/i.test(fl) || /supreme|legendary|grail|ultra|royalty|limited/i.test(fl)) return "";
    return fl;
  };
  const prevStoreFlag = getStoreStatusFlag(prev);
  const nextStoreFlag = getStoreStatusFlag(next);
  if (prevStoreFlag !== nextStoreFlag && nextStoreFlag) {
    diffs.push({
      field: "Статус на сайте",
      before: prevStoreFlag || "не был указан",
      after: nextStoreFlag,
      summary: prevStoreFlag ? `Статус на сайте: ${prevStoreFlag} -> ${nextStoreFlag}` : `Статус на сайте: ${nextStoreFlag}`
    });
  }

  const prevDrop = normCleanText(prev.dropInfo || prev.preSaleDate);
  const nextDrop = normCleanText(next.dropInfo || next.preSaleDate);
  if (prevDrop !== nextDrop && nextDrop) {
    diffs.push({
      field: "Дата выхода",
      before: prevDrop || "не была указана",
      after: nextDrop,
      summary: prevDrop ? `Дата релиза: ${prevDrop} -> ${nextDrop}` : `Назначена дата релиза: ${nextDrop}`
    });
  }

  const prevSer = normCleanText(prev.series);
  const nextSer = normCleanText(next.series);
  if (prevSer !== nextSer && nextSer) {
    diffs.push({
      field: "Серия",
      before: prevSer || "не была указана",
      after: nextSer,
      summary: prevSer ? `Серия изменена: «${prevSer}» -> «${nextSer}»` : `Указана серия: «${nextSer}»`
    });
  }

  const prevLic = normCleanText(prev.license);
  const nextLic = normCleanText(next.license);
  if (prevLic !== nextLic && nextLic) {
    diffs.push({
      field: "Лицензия",
      before: prevLic || "не была указана",
      after: nextLic,
      summary: prevLic ? `Лицензия: ${prevLic} -> ${nextLic}` : `Указана лицензия: ${nextLic}`
    });
  }

  const prevDesc = normCleanText(prev.description);
  const nextDesc = normCleanText(next.description);
  if (!prevDesc && nextDesc && !isInternalFunkoStaffNote(nextDesc) && nextDesc !== nextName) {
    diffs.push({
      field: "Описание",
      before: "не было",
      after: "добавлено",
      summary: "Добавлено официальное текстовое описание фигурки"
    });
  }

  return diffs;
}

// ===================== STATE & HISTORY STORAGE =====================
function compactItemForSave(r) {
  if (r.kind === "uncreated_404" && !r.eanDecoded) {
    return { sku: r.sku, kind: "uncreated_404", checkedAt: r.checkedAt };
  }
  if (r.kind === "already_live") {
    return { sku: r.sku, kind: "already_live", name: r.name || "", checkedAt: r.checkedAt };
  }
  return r;
}

function loadState() {
  const itemsMap = new Map();
  const eanDict = new Map();
  let hasPriorBaseline = false;

  if (fs.existsSync(STATE_FILE_GZ)) {
    try {
      const parsed = readGzipJson(STATE_FILE_GZ);
      if (parsed && typeof parsed === "object") {
        hasPriorBaseline = Boolean(parsed.hasPriorBaseline);
        if (parsed.eanDict && typeof parsed.eanDict === "object") {
          for (const [k, v] of Object.entries(parsed.eanDict)) eanDict.set(k, v);
        }
        if (Array.isArray(parsed.items)) {
          for (const item of parsed.items) itemsMap.set(Number(item.sku), sanitizeLegacyRecordLimited(item));
        }
      }
      console.log(`[STATE] Loaded ${itemsMap.size} SKUs, ${eanDict.size} EAN entries (baseline=${hasPriorBaseline})`);
    } catch (e) {
      console.error("[STATE] Failed to read state.json.gz, starting fresh:", e.message);
    }
  }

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
  for (const r of itemsMap.values()) compactItems.push(compactItemForSave(r));

  const dictObj = {};
  for (const [k, v] of eanDict.entries()) dictObj[k] = v;

  const payload = JSON.stringify({
    version: "2.0",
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
  // Deduplicate exact same (ts + sku + type) in case periodic checkpoint already saved some
  const seenKey = new Set();
  const combined = [];
  for (const ev of [...newEvents, ...prevEvents]) {
    const t = Date.parse(ev?.ts || "");
    if (Number.isNaN(t) || t < cutoffMs) continue;
    const key = `${ev.sku}|${ev.type}|${(ev.notes || []).join(";")}|${String(ev.ts).slice(0, 16)}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    combined.push(ev);
  }
  combined.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const trimmed = combined.slice(0, 10000);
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

function buildHistoryEntry(sku, type, rec, notes, changes = [], newImages = [], isNewSeries = false) {
  const allImgs = rec.hasPhotos && Array.isArray(rec.images) && rec.images.length > 0
    ? rec.images
    : rec.eanImageUrl
    ? [rec.eanImageUrl]
    : [];
  const features = [];
  if (rec.isChase || rec.eanHasChaseHint) features.push("Chase");
  if (rec.eanHasGitdHint) features.push("Glow-in-the-Dark");
  if (rec.eanHasFlockedHint) features.push("Flocked");
  if (rec.hasOctane5) features.push("Octane5");
  if (rec.figureHeight) features.push(rec.figureHeight);

  const trueLoyaltyFlag = !isRegularStoreOrExclusiveFlag(rec.loyaltyExclusiveFlag)
    ? rec.loyaltyExclusiveFlag || ""
    : !isRegularStoreOrExclusiveFlag(rec.flag) && rec.isLimited
    ? rec.flag || ""
    : "";
  const effectiveExcl =
    rec.exclusivity ||
    rec.retailerName ||
    (/exclusive/i.test(rec.flag || "") && !/limited/i.test(rec.flag || "") ? rec.flag : "");

  return {
    ts: new Date().toISOString(),
    sku,
    type,
    isNewSeries: Boolean(isNewSeries),
    title: rec.name || rec.eanName || rec.series || `SKU ${sku}`,
    name: rec.name || "",
    eanName: rec.eanName || "",
    boxNumber: rec.boxNumber || rec.eanBoxNumber || "",
    price: rec.priceFormatted && rec.priceFormatted !== "—" ? rec.priceFormatted : rec.eanEurPrice || rec.eanWholesaleUsd || "",
    euPrice: rec.eu?.price || "",
    euLink: rec.eu?.online ? rec.eu.url || "" : "",
    series: rec.series || "",
    license: rec.license || "",
    exclusivity: effectiveExcl,
    features,
    description: rec.description ? String(rec.description).slice(0, 320) : "",
    isLimited: Boolean(rec.isLimited),
    loyaltyFlag: trueLoyaltyFlag,
    pieceCount: rec.loyaltyExclusivePieceCount || null,
    dropInfo: rec.dropInfo || rec.preSaleDate || "",
    notes: notes || [],
    changes: changes || [],
    imgUrl: allImgs[0] || "",
    allImages: allImgs.slice(0, 10),
    newImages: (newImages || []).slice(0, 10),
    photoCount: rec.photoCount || allImgs.length,
    ean13: rec.ean13 || calcEAN13(sku),
    eanSources: rec.eanSources || [],
    eanEta: rec.eanExactEta || "",
    pdpLink: rec.pdpLink || `${FUNKO_ORIGIN}/${sku}.html`
  };
}

export function appendChangeLogEntry(item, ev) {
  if (!item || !ev || !ev.ts) return;
  if (!Array.isArray(item.changeLog)) item.changeLog = [];
  const compactChanges = Array.isArray(ev.changes)
    ? ev.changes
        .map((c) => [normCleanText(c.field), normCleanText(c.before), normCleanText(c.after)])
        .filter((c) => c[0] || c[2])
    : [];
  const compactNotes =
    compactChanges.length > 0
      ? []
      : Array.isArray(ev.notes)
      ? ev.notes.map((n) => normCleanText(n)).filter(Boolean).slice(0, 6)
      : [];
  if (compactChanges.length === 0 && compactNotes.length === 0 && !ev.type) return;

  const tsMin = String(ev.ts).slice(0, 16);
  const sig = `${ev.type || "field_update"}|${JSON.stringify(compactChanges)}|${JSON.stringify(compactNotes)}|${tsMin}`;
  const exists = item.changeLog.some((x) => {
    const xSig = `${x.t || "field_update"}|${JSON.stringify(x.c || [])}|${JSON.stringify(x.n || [])}|${String(x.ts || "").slice(0, 16)}`;
    return xSig === sig;
  });
  if (!exists) {
    const entry = { ts: ev.ts, t: ev.type || "field_update" };
    if (compactChanges.length > 0) entry.c = compactChanges;
    if (compactNotes.length > 0) entry.n = compactNotes;
    item.changeLog.push(entry);
    item.changeLog.sort((a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0));
    if (item.changeLog.length > 200) item.changeLog.length = 200;
  }
  const evMs = Date.parse(ev.ts);
  const fsMs = Date.parse(item.firstSeenAt || "");
  if (!Number.isNaN(evMs) && (Number.isNaN(fsMs) || evMs < fsMs)) {
    item.firstSeenAt = ev.ts;
  }
}

// ===================== 12 VERIFIED EAN DATABASES (11 SERVER + DOBRÉ-KNIHY SYNC) =====================
function mergeEanDictEntry(eanDict, barcode, patch) {
  const upc = normalizeBarcodeToUpc12(barcode);
  if (!upc) return null;
  const prev = eanDict.get(upc) || { upc, ean13: "0" + upc };
  const next = { ...prev };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null && v !== "") next[k] = v;
  }
  eanDict.set(upc, next);
  return next;
}

function isGenericPlaceholderTitle(s) {
  const v = normCleanText(s);
  if (!v) return true;
  return /\bFunko\s+POP!?\s*\d+\b|\bImg\s+Pop\s+\d+\b|\bPOP!?\s*\d+\b|\bCHAR\s*\d+\b|\bTBD\b/i.test(v);
}

export function synthesizeBestEanTitle(entry) {
  const pf = normCleanText(entry.pfName || "");
  const heo = normCleanText(entry.heoTitle || "");
  const ds = normCleanText(entry.dsTitle || "");
  const dk = normCleanText(entry.dkTitle || "");
  const mc = normCleanText(entry.mcTitle || "");
  const pb = normCleanText(entry.pbTitle || "");
  const kd = normCleanText(entry.kdTitle || "");
  const ibs = normCleanText(entry.ibsTitle || "");
  const inn = normCleanText(entry.inTitle || "");
  const rx = normCleanText(entry.rxTitle || "");
  let ew = normCleanText(entry.ewTitle || "");
  if (ew) ew = ew.replace(/\s+Funko\s+Pop!?\s+Figur$/i, "").trim();
  const cs = normCleanText(entry.csTitle || "");

  const candidates = [pf, heo, ds, dk, mc, pb, kd, ibs, inn, rx, ew, cs].filter(Boolean);
  const realCandidates = candidates.filter((c) => !isGenericPlaceholderTitle(c));

  // Priority 1: If ANY source explicitly has a Limited Edition tier (Ultra LE / Supreme LE / Elite LE / Limited Edition),
  // prefer that title over a generic non-LE title (e.g. Palletfly missing "Ultra LE" on Eradicator 93442)!
  const leTitle = realCandidates.find((c) => EAN_LIMITED_TIER_RE.test(c));
  let best = leTitle || realCandidates[0] || candidates[0] || "";

  if (best) {
    const allJoined = candidates.join(" ");
    if (!/\bchase\b|w\/\s*ch\b|styles\s+may\s+vary/i.test(best) && /\bchase\b|w\/\s*ch\b/i.test(allJoined)) {
      best += " (w/ Chase)";
    }
    if (!/\bglow\b|\bgitd\b|\(gw\)/i.test(best) && /glow[- ]in[- ]the[- ]dark|\(glow\)|\(gw\)|im dunkeln leuchtet|leuchtet im dunkeln/i.test(allJoined)) {
      best += " (Glow-in-the-Dark)";
    }
    if (!/\bflocked\b|\(fl\)/i.test(best) && /\bflocked\b|\(fl\)|\bbeflockt\b/i.test(allJoined)) {
      best += " (Flocked)";
    }
    if (!/\bdiamond\b|\bdglt\b|\bglitter\b/i.test(best) && /\bdiamond\s+glitter\b|\(dglt\)/i.test(allJoined)) {
      best += " (Diamond Glitter)";
    }
  }
  return best;
}

export function applyEanEntryToRecord(rec, entry) {
  if (!rec || !entry || rec.kind === "already_live") return { changed: false, notes: [], changes: [], newImages: [] };
  const prevHadAnyName = Boolean(normCleanText(rec.name) || normCleanText(rec.eanName));
  const prevEanName = normCleanText(rec.eanName);
  const prevIsLimited = Boolean(rec.isLimited);
  const prevLimTier = normCleanText(rec.loyaltyExclusiveFlag);
  const prevEanImg = rec.eanImageUrl || "";
  const prevEanEta = rec.eanExactEta || "";

  const rawBestName = synthesizeBestEanTitle(entry);
  const hasHigherPriorityEnglishTitle = Boolean(
    [entry.pfName, entry.heoTitle, entry.dsTitle, entry.dkTitle, entry.mcTitle, entry.pbTitle].some(
      (t) => t && !isGenericPlaceholderTitle(t)
    )
  );
  const rawHasLeUpgrade = Boolean(EAN_LIMITED_TIER_RE.test(rawBestName) && !EAN_LIMITED_TIER_RE.test(prevEanName));
  const bothPlaceholders = Boolean(
    prevEanName && rawBestName && isGenericPlaceholderTitle(prevEanName) && isGenericPlaceholderTitle(rawBestName)
  );
  const bestName =
    prevEanName && !isGenericPlaceholderTitle(prevEanName) && !hasHigherPriorityEnglishTitle && !rawHasLeUpgrade
      ? prevEanName
      : bothPlaceholders && !rawHasLeUpgrade && prevEanName.length >= rawBestName.length
      ? prevEanName
      : rawBestName;
  const hasExtra = Boolean(
    bestName ||
      entry.heoImageUrl ||
      entry.dsImageUrl ||
      entry.dkImageUrl ||
      entry.mcImageUrl ||
      entry.pbImageUrl ||
      entry.inImageUrl ||
      entry.kdImageUrl ||
      entry.heoEta ||
      entry.dsEta ||
      entry.dkEta ||
      entry.mcEta ||
      entry.inEta ||
      entry.kdEta
  );
  if (!hasExtra) return { changed: false, notes: [], changes: [], newImages: [] };

  const sources = [];
  if (entry.pfName) sources.push("Palletfly");
  if (entry.heoTitle || entry.heoImageUrl) sources.push("Heo");
  if (entry.dsTitle || entry.dsImageUrl) sources.push("DSModellismo");
  if (entry.dkTitle || entry.dkImageUrl) sources.push(entry.dkSource || "DobréKnihy");
  if (entry.rxTitle) sources.push("Reflexshop");
  if (entry.mcTitle || entry.mcImageUrl) sources.push("MysteryCollective");
  if (entry.pbTitle || entry.pbImageUrl) sources.push("Pokebreak");
  if (entry.inTitle || entry.inImageUrl || entry.inEta) sources.push("Innelec");
  if (entry.ewTitle) sources.push("Elbenwald");
  if (entry.kdTitle) sources.push("KnihyDobrovsky");
  if (entry.ibsTitle) sources.push("IBS");
  if (entry.csTitle) sources.push("Coolshop");

  const allFlagText = [
    entry.pfName,
    entry.heoTitle,
    entry.dsTitle,
    entry.dkTitle,
    entry.rxTitle,
    entry.mcTitle,
    entry.pbTitle,
    entry.inTitle,
    entry.ewTitle,
    entry.kdTitle,
    entry.ibsTitle,
    entry.csTitle,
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
  rec.eanEurPrice =
    entry.ewPriceEur || entry.heoPriceEur || entry.dsPriceEur || entry.dkPriceEur || entry.pbPriceEur || entry.ibsPriceEur || rec.eanEurPrice || "";
  rec.eanB2bCreatedDate = entry.ewCreatedDate || rec.eanB2bCreatedDate || "";
  rec.eanExactEta = entry.heoEta || entry.kdEta || entry.dsEta || entry.dkEta || entry.mcEta || entry.inEta || rec.eanExactEta || "";
  rec.eanBoxNumber = entry.kdBoxNumber || entry.dkBoxNumber || entry.mcBoxNumber || rec.eanBoxNumber || "";
  rec.eanDescription = entry.heoDescription || entry.ewDescription || rec.eanDescription || "";
  rec.eanGrams = entry.heoGrams ?? entry.ewGrams ?? rec.eanGrams ?? null;
  rec.eanAsin = entry.pfAsin || rec.eanAsin || "";
  rec.eanImageUrl =
    entry.heoImageUrl ||
    entry.dsImageUrl ||
    entry.dkImageUrl ||
    entry.mcImageUrl ||
    entry.pbImageUrl ||
    entry.inImageUrl ||
    entry.kdImageUrl ||
    entry.ibsImageUrl ||
    entry.ewImageUrl ||
    entry.pfImageUrl ||
    rec.eanImageUrl ||
    "";
  rec.eanHasChaseHint = /styles may vary|\bchase\b|w\/ch\b/i.test(allFlagText);
  rec.eanHasGitdHint = /glow[- ]in[- ]the[- ]dark|\(glow\)|\(gw\)|im dunkeln leuchtet|leuchtet im dunkeln|\bgitd\b/i.test(allFlagText);
  rec.eanHasFlockedHint = /\bflocked\b|\(fl\)|\bbeflockt\b/i.test(allFlagText);
  const eanLimTier = extractEanLimitedTier(allFlagText);
  if (eanLimTier) {
    rec.isLimited = true;
    if (!rec.loyaltyExclusiveFlag || isRegularStoreOrExclusiveFlag(rec.loyaltyExclusiveFlag)) {
      rec.loyaltyExclusiveFlag = eanLimTier;
    }
  }
  rec.eanLinks = {
    palletfly: entry.pfUrl || rec.eanLinks?.palletfly || "",
    heo: entry.heoUrl || rec.eanLinks?.heo || "",
    dsmodellismo: entry.dsUrl || rec.eanLinks?.dsmodellismo || "",
    dobreknihy: entry.dkUrl || rec.eanLinks?.dobreknihy || "",
    reflexshop: entry.rxUrl || rec.eanLinks?.reflexshop || "",
    mysterycollective: entry.mcUrl || rec.eanLinks?.mysterycollective || "",
    pokebreak: entry.pbUrl || rec.eanLinks?.pokebreak || "",
    innelec: entry.inUrl || rec.eanLinks?.innelec || "",
    elbenwald: entry.ewUrl || rec.eanLinks?.elbenwald || "",
    knihydobrovsky: entry.kdUrl || rec.eanLinks?.knihydobrovsky || "",
    ibs: entry.ibsUrl || rec.eanLinks?.ibs || ""
  };

  normalizeRecordKind(rec);

  const notes = [];
  const changes = [];
  const newImages = [];

  if (!prevHadAnyName && bestName) {
    const summary = `Раскрыто имя по EAN (${sources.join(", ")}): «${bestName}»`;
    notes.push(summary);
    changes.push({ field: "Имя (EAN)", before: "скрыто на Funko", after: bestName, summary });
  } else if (!rec.seededFromHtml && prevEanName && bestName && prevEanName !== bestName && !normCleanText(rec.name)) {
    const summary = `Уточнено имя по EAN: «${bestName}»`;
    notes.push(summary);
    changes.push({ field: "Имя (EAN)", before: prevEanName, after: bestName, summary });
  }
  if (!rec.seededFromHtml && eanLimTier && (!prevIsLimited || (!prevLimTier && eanLimTier !== prevLimTier))) {
    const summary = `Подтверждён статус лимитки по EAN: ${eanLimTier}`;
    notes.push(summary);
    changes.push({ field: "Лимитка", before: prevLimTier || "обычный выпуск", after: eanLimTier, summary });
  }
  if (!rec.seededFromHtml && !rec.hasPhotos && !prevEanImg && rec.eanImageUrl) {
    const summary = "Найдено превью-фото во внешней B2B-базе";
    notes.push(summary);
    changes.push({ field: "Фото (B2B)", before: "не было", after: "добавлено превью", summary });
    newImages.push(rec.eanImageUrl);
  }
  if (!rec.seededFromHtml && !prevEanEta && rec.eanExactEta) {
    const summary = `Найдена дата релиза (ETA): ${rec.eanExactEta}`;
    notes.push(summary);
    changes.push({ field: "Дата релиза (ETA)", before: "не была указана", after: rec.eanExactEta, summary });
  }
  return { changed: notes.length > 0, notes, changes, newImages };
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

// 2. Heo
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
        if (!upc && /^FK(\d{5,6})$/i.test(fkCode)) upc = calcUPC(fkCode.replace(/^FK/i, ""));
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

// 3. Elbenwald (scoped strictly to targetSkusSet when running in shard mode!)
async function fetchElbenwaldPrefixes(eanDict, itemsMap, targetSkusSet = null) {
  const prefixes = new Set();
  const patchObj = {};

  for (const r of itemsMap.values()) {
    if (targetSkusSet && !targetSkusSet.has(r.sku)) continue;
    if (!isDb404Kind(r.kind) || r.kind === "went_live") continue;
    if (normCleanText(r.name) || r.eanDecoded) continue;
    if (r.kind !== "404_extra_data" && !r.isLimited) continue;
    const upc = r.upc || calcUPC(r.sku);
    if (upc && upc.length >= 10) prefixes.add(upc.slice(0, 10));
  }

  const list = Array.from(prefixes).slice(0, targetSkusSet ? 25 : 80);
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
          const patch = {
            ewTitle: normCleanText(prod.title || ""),
            ewPriceEur: v.price ? `${v.price} €` : "",
            ewCreatedDate: prod.created_at ? String(prod.created_at).slice(0, 10) : "",
            ewDescription: htmlToPlainText(prod.body_html || ""),
            ewGrams: v.grams || null,
            ewImageUrl: prod.image?.src || prod.images?.[0]?.src || "",
            ewUrl: `https://elbenwald.de/products/${handle}`
          };
          const merged = mergeEanDictEntry(eanDict, upc, patch);
          if (merged) patchObj[upc] = merged;
          matched++;
        } catch (_) {}
      }
    } catch (_) {}
  }
  return { matched, patchObj };
}

// 4. KnihyDobrovsky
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

// 5. IBS + Algolia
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

// 6. DSModellismo.it (Italian WooCommerce Store REST API — leaks 2027 EMEA preorders up to 101xxx!)
export function parseDsModellismoProduct(p) {
  if (!p || typeof p !== "object") return null;
  const rawTitle = decodeHtmlEntities(p.name || "").replace(/\s*[-–—]\s*Damaged\s+packaging\b.*$/i, "").trim();
  if (!rawTitle) return null;
  // Filter generic placeholder titles like "Funko POP Img Pop 4", "Funko POP Star Wars POP 1", "TBD"
  if (/\bImg\s+Pop\s+\d+\b|\bPOP\s+\d+\b|\bTBD\b/i.test(rawTitle)) return null;

  const fullText = `${rawTitle} ${p.short_description || ""} ${p.description || ""}`;
  const isFunkoNamed = /\bfunko\b|\bpop!\b|\bbitty\s+pop\b/i.test(rawTitle);

  // 1. Strict Funko UPC-12 / EAN-13 with exact check-digit validation
  let matchedUpc = "";
  const barcodeMatches = fullText.match(/\b(?:0?889698\d{6}|0?199014\d{6})\b/g) || [];
  for (const bc of barcodeMatches) {
    const u = normalizeBarcodeToUpc12(bc);
    const sku = upcToFunkoSku(u);
    if (sku && calcUPC(sku) === u) {
      matchedUpc = u;
      break;
    }
  }

  // 2. Fallback: explicit FK/FU prefix in SKU, or 5-6 digit SKU ONLY when product title explicitly names Funko
  if (!matchedUpc) {
    const skuRaw = String(p.sku || "").trim();
    const fkM = skuRaw.match(/^F[KU](\d{5,6})/i);
    if (fkM) {
      matchedUpc = calcUPC(Number(fkM[1]));
    } else if (isFunkoNamed && /^(?:8\d{4}|9\d{4}|10\d{4})$/.test(skuRaw)) {
      matchedUpc = calcUPC(Number(skuRaw));
    }
  }
  if (!matchedUpc) return null;

  const rawImg = p.images?.[0]?.src || "";
  const isPlaceholderImg = !rawImg || !/^https?:\/\//i.test(rawImg) || /foto[-_]?in[-_]?arrivo|placeholder|no[-_]?image|default\.image|coming[-_]?soon|missing/i.test(rawImg);
  const priceCents = Number(p.prices?.price || 0);
  const dsPriceEur = priceCents > 0 ? `${(priceCents / 100).toFixed(2)} €` : "";
  const etaMatch = htmlToPlainText(fullText).match(
    /uscita[^0-9]{0,25}(\d{1,2}[\/.-]\d{1,2}[\/.-]202\d|\b(?:gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\s+202\d|\bQ[1-4]\s*202\d)/i
  );

  return {
    upc: matchedUpc,
    patch: {
      dsTitle: rawTitle,
      dsPriceEur,
      dsEta: etaMatch ? normCleanText(etaMatch[1]) : "",
      dsImageUrl: isPlaceholderImg ? "" : rawImg,
      dsUrl: p.permalink || ""
    }
  };
}

async function fetchDsModellismo(eanDict, isFullBackfill = false) {
  let ingested = 0;
  const pageUrls = [];

  // Preorders in Funko Pop (cat 439, ~2531 items total): full backfill scans all ~28 pages; regular runs scan newest 600 preorders + 200 latest additions
  const preorderPages = isFullBackfill ? 28 : 6;
  for (let p = 1; p <= preorderPages; p++) {
    pageUrls.push(
      `https://www.dsmodellismo.it/wp-json/wc/store/v1/products?category=439&stock_status=onbackorder&per_page=100&orderby=date&order=desc&page=${p}`
    );
  }
  for (let p = 1; p <= 2; p++) {
    pageUrls.push(`https://www.dsmodellismo.it/wp-json/wc/store/v1/products?category=439&per_page=100&orderby=date&order=desc&page=${p}`);
  }
  const extraCats = [522, 454, 476]; // Special, Bitty Pop, Altri Funko
  for (const cat of extraCats) {
    for (let p = 1; p <= (isFullBackfill ? 2 : 1); p++) {
      pageUrls.push(`https://www.dsmodellismo.it/wp-json/wc/store/v1/products?category=${cat}&per_page=100&orderby=date&order=desc&page=${p}`);
    }
  }

  // Polite concurrency of 4 requests at a time
  const CONCURRENCY = 4;
  for (let i = 0; i < pageUrls.length; i += CONCURRENCY) {
    const batch = pageUrls.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (url) => {
        try {
          const r = await fetchWithTimeout(
            url,
            { headers: { Accept: "application/json", "Accept-Language": "it-IT,it;q=0.9,en;q=0.8" } },
            20000
          );
          if (!r.ok) return;
          const rows = await r.json().catch(() => []);
          if (!Array.isArray(rows) || rows.length === 0) return;
          for (const prod of rows) {
            const parsed = parseDsModellismoProduct(prod);
            if (!parsed) continue;
            mergeEanDictEntry(eanDict, parsed.upc, parsed.patch);
            ingested++;
          }
        } catch (_) {}
      })
    );
    if (i + CONCURRENCY < pageUrls.length) await sleep(150);
  }

  return ingested;
}

// 7. Dobré-Knihy.cz / 403-Sync synced JSON file (populated from user's Chrome Companion Extension)
export function loadDobreKnihyImport(eanDict, filePath = DOBRE_KNIHY_FILE) {
  if (!fs.existsSync(filePath)) return 0;
  let ingested = 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed.entries === "object"
      ? Object.values(parsed.entries)
      : [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const upc = normalizeBarcodeToUpc12(row.upc || row.ean13 || "") || (row.sku ? calcUPC(Number(row.sku)) : "");
      const dkTitle = normCleanText(row.dkTitle || row.title || row.name || "");
      if (!upc || !dkTitle) continue;
      mergeEanDictEntry(eanDict, upc, {
        dkTitle,
        dkBoxNumber: normCleanText(row.dkBoxNumber || row.boxNumber || ""),
        dkPriceEur: normCleanText(row.dkPriceEur || row.dkPrice || row.price || ""),
        dkEta: normCleanText(row.dkEta || row.eta || ""),
        dkImageUrl: normCleanText(row.dkImageUrl || row.imageUrl || ""),
        dkUrl: normCleanText(row.dkUrl || row.url || ""),
        dkSource: normCleanText(row.dkSource || row.source || "DobréKnihy")
      });
      ingested++;
    }
  } catch (e) {
    console.warn("[EAN-DK] Could not read dobre-knihy-ean.json:", e.message);
  }
  return ingested;
}

// 8. Pokebreak.eu (Czech Shoptet store — open Asmodee CZ catalog with FK<sku> codes up to 99xxx, zero Cloudflare!)
export function parsePokebreakCatalogHtml(html) {
  const results = [];
  if (!html) return results;
  const blocks = String(html).split('<div class="product"').slice(1);
  for (const b of blocks) {
    const fkM = b.match(/data-micro="sku">F[KU](\d{5,6})</i) || b.match(/\bFK(\d{5,6})\b/);
    if (!fkM) continue;
    const sku = Number(fkM[1]);
    if (!sku || sku < 10000 || sku > 199999) continue;
    const upc = calcUPC(sku);
    if (!upc) continue;

    const nameM = b.match(/data-micro="name"[^>]*>([\s\S]*?)<\/span>/i) || b.match(/class="name"[^>]*>([\s\S]*?)<\/a>/i);
    const title = normCleanText(htmlToPlainText(nameM ? nameM[1] : ""));
    if (!title || isGenericPlaceholderTitle(title)) continue;

    const hrefM = b.match(/href="([^"]+)"/);
    const pbUrl = hrefM ? (hrefM[1].startsWith("http") ? hrefM[1] : `https://www.pokebreak.eu${hrefM[1]}`) : "";
    const imgM = b.match(/data-src="([^"]+)"|src="(https:\/\/cdn\.myshoptet\.com[^"]+)"/i);
    const rawImg = imgM ? (imgM[1] || imgM[2] || "").trim() : "";
    const pbImageUrl =
      rawImg && /^https?:\/\//i.test(rawImg) && !/missing_images|placeholder|no[-_]?image/i.test(rawImg) ? rawImg : "";

    results.push({ upc, patch: { pbTitle: title, pbImageUrl, pbUrl } });
  }
  return results;
}

async function fetchPokebreak(eanDict, isFullBackfill = false) {
  let ingested = 0;
  const urls = [];
  const mainPages = isFullBackfill ? 45 : 10;
  for (let p = 1; p <= mainPages; p++) {
    urls.push(p === 1 ? "https://www.pokebreak.eu/funko/?order=-date" : `https://www.pokebreak.eu/funko/strana-${p}/?order=-date`);
  }
  const prePages = isFullBackfill ? 6 : 2;
  for (let p = 1; p <= prePages; p++) {
    urls.push(p === 1 ? "https://www.pokebreak.eu/predobjednavky/?order=-date" : `https://www.pokebreak.eu/predobjednavky/strana-${p}/?order=-date`);
  }
  const figPages = isFullBackfill ? 10 : 2;
  for (let p = 1; p <= figPages; p++) {
    urls.push(p === 1 ? "https://www.pokebreak.eu/funko-figurky-2/?order=-date" : `https://www.pokebreak.eu/funko-figurky-2/strana-${p}/?order=-date`);
  }

  const CONCURRENCY = 4;
  for (let i = 0; i < urls.length; i += CONCURRENCY) {
    await Promise.all(
      urls.slice(i, i + CONCURRENCY).map(async (u) => {
        try {
          const r = await fetchWithTimeout(u, { headers: { "Accept-Language": "cs-CZ,cs;q=0.9,en;q=0.8" } }, 15000);
          if (!r.ok) return;
          const html = await r.text();
          for (const item of parsePokebreakCatalogHtml(html)) {
            mergeEanDictEntry(eanDict, item.upc, item.patch);
            ingested++;
          }
        } catch (_) {}
      })
    );
    if (i + CONCURRENCY < urls.length) await sleep(120);
  }
  return ingested;
}

// 9. MysteryCollective.com (US Shopify store — EE Distribution single figures only, wholesale cases filtered out!)
const MC_CASE_TITLE_RE =
  /\bcase\s+of\s+\d+\b|\(\s*case\b|\bassortment\b|\bmaster\s+case\b|\bdisplay\s+case\b|\bcounter\s+display\b|\b\d+\s*pc\s+pdq\b|\bpdq\b|\bcase\s+pack\b|\binner\s+case\b/i;

export function parseMysteryCollectiveProducts(products) {
  const results = [];
  if (!Array.isArray(products) || products.length === 0) return results;

  const imgFreq = new Map();
  for (const p of products) {
    const img = String(p?.images?.[0]?.src || "").trim();
    if (img) imgFreq.set(img, (imgFreq.get(img) || 0) + 1);
  }
  const placeholderImgs = new Set([...imgFreq.entries()].filter(([, cnt]) => cnt >= 4).map(([u]) => u));

  for (const p of products) {
    if (!p || typeof p !== "object") continue;
    const title = normCleanText(p.title || "");
    if (!title || isGenericPlaceholderTitle(title)) continue;

    const metaText = `${title} ${p.vendor || ""} ${p.product_type || ""} ${(Array.isArray(p.tags) ? p.tags : []).join(" ")}`;
    if (!/funko|pop!/i.test(metaText)) continue;

    // Exclude wholesale cases, assortments, and PDQ displays — keep individual retail figures only
    if (MC_CASE_TITLE_RE.test(title)) continue;

    const variants = Array.isArray(p.variants) ? p.variants : [];
    const bodyText = htmlToPlainText(p.body_html || "");
    const rawImg = String(p.images?.[0]?.src || "").trim();
    const mcImageUrl =
      rawImg &&
      /^https?:\/\//i.test(rawImg) &&
      !placeholderImgs.has(rawImg) &&
      !/coming[-_ ]?soon|placeholder|no[-_ ]?image|\.gif(\?|$)/i.test(rawImg)
        ? rawImg
        : "";
    const mcUrl = p.handle ? `https://mysterycollective.com/products/${p.handle}` : "";
    const boxM = title.match(/#(\d{1,5})\b/);
    const mcBoxNumber = boxM ? boxM[1] : "";
    const etaM = `${title} ${bodyText}`.match(
      /(?:ships?\s*~?|expected|release|coming|available|pre-?order[, ]+ships?\s*~?)\s*[:~-]?\s*((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+202[678]|Q[1-4]\s*202[678])/i
    );
    const mcEta = etaM ? normCleanText(etaM[1]) : "";

    const seenUpcs = new Set();
    for (const v of variants) {
      const rawSku = String(v?.sku || "").trim();
      const rawBc = String(v?.barcode || "").replace(/\D/g, "");

      // Exclude wholesale case variant codes ending with letter suffix (e.g. FU100564A, FU99456A)
      if (/^(?:FU|FK|FUN|FNK)0?\d{5,6}[A-Z]{1,2}$/i.test(rawSku)) continue;

      let upc = "";
      for (const cand of [rawBc, rawSku.replace(/\D/g, "")]) {
        const u12 = normalizeBarcodeToUpc12(cand);
        const skuFromBc = u12 ? upcToFunkoSku(u12) : null;
        if (skuFromBc && skuFromBc >= 10000 && skuFromBc <= 199999 && calcUPC(skuFromBc) === u12) {
          upc = u12;
          break;
        }
      }
      if (!upc) {
        const mCode = rawSku.match(/^(?:FU|FK|FUN|FNK)0?(\d{5,6})$/i);
        if (mCode) {
          const sku = Number(mCode[1]);
          if (sku >= 10000 && sku <= 199999) upc = calcUPC(sku);
        }
      }
      if (!upc) {
        const blob = `${bodyText} ${(Array.isArray(p.tags) ? p.tags : []).join(" ")}`;
        const mUpc = blob.match(/0?((?:889698|199014)\d{6})/);
        if (mUpc) {
          const u12 = mUpc[1];
          const skuFromBc = upcToFunkoSku(u12);
          if (skuFromBc && calcUPC(skuFromBc) === u12) upc = u12;
        }
      }

      if (!upc || seenUpcs.has(upc)) continue;
      seenUpcs.add(upc);

      results.push({
        upc,
        patch: {
          mcTitle: title,
          mcImageUrl,
          mcUrl,
          mcEta,
          mcBoxNumber
        }
      });
    }
  }
  return results;
}

async function fetchMysteryCollective(eanDict) {
  const allProducts = [];
  const MAX_PAGES = 12;
  for (let page = 1; page <= MAX_PAGES; page++) {
    try {
      const url = `https://mysterycollective.com/collections/funko/products.json?limit=250&page=${page}`;
      const r = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 15000);
      if (!r.ok) {
        console.warn(`[MC] Stopped at page ${page}: HTTP ${r.status}`);
        break;
      }
      const text = await r.text();
      if (!text.trim().startsWith("{")) {
        console.warn(`[MC] Stopped at page ${page}: non-JSON response`);
        break;
      }
      const data = JSON.parse(text);
      const prods = Array.isArray(data?.products) ? data.products : [];
      if (prods.length === 0) break;
      allProducts.push(...prods);
      if (prods.length < 250) break;
      await sleep(1200);
    } catch (e) {
      console.warn(`[MC] Error on page ${page}: ${e.message}`);
      break;
    }
  }
  let ingested = 0;
  for (const item of parseMysteryCollectiveProducts(allProducts)) {
    mergeEanDictEntry(eanDict, item.upc, item.patch);
    ingested++;
  }
  return ingested;
}

// 10. Innelec.com (Official French Funko B2B wholesaler — open catalog, unmasks US POP! 1..7 stubs, auto-translated FR->EN!)
const INNELEC_PACK_RE =
  /\b(?:assortiment|display|barquette|pr[ée]sentoir|master\s*carton|case\s*of|bundle\s*box|(?:[6-9]|[1-9]\d+)\s*pc[es]{0,2}s?)\b/i;

const INNELEC_ACRONYMS = new Set([
  "POP", "POP!", "TMNT", "GOT", "SFX", "BTSV", "MOT", "HP", "SW", "DC", "NBA", "NFL", "MLB", "MLS", "WNBA",
  "WWE", "MHA", "JJK", "DBZ", "DBS", "ACOTAR", "ACOWAR", "ACOSF", "FNAF", "MM2", "MT", "GITD", "LE", "XL",
  "R2-D2", "C-3PO", "K-3PO", "R5-D4", "AT-AT", "YF-19", "DLX", "UV", "TV", "FC", "UK", "US", "S1", "S2",
  "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "S11", "S12", "S13", "S14", "S15", "S16", "S17", "S18",
  "S19", "S20", "S21", "Q1", "Q2", "Q3", "Q4", "II", "III", "IV", "VI", "VII", "VIII", "IX"
]);

const INNELEC_FR_EN_RULES = [
  [/\bCALENDRIER\s+DE\s+L['’]?AVENT\b/gi, "Countdown Calendar"],
  [/\bRAIPONCE\b/gi, "Rapunzel"],
  [/\bMAL[ÉE]FIQUE\b/gi, "Maleficent"],
  [/\bBLANCHE[- ]NEIGE\b/gi, "Snow White"],
  [/\bCENDRILLON\b/gi, "Cinderella"],
  [/\bTORTUES\s+NINJA\b/gi, "TMNT"],
  [/\bBOB\s+L['’]?[ÉE]PONGE\b/gi, "SpongeBob"],
  [/\bCRABE\s+CROUSTILLANT\b/gi, "Krusty Krab"],
  [/\bCHAPEAU\s+CHOIXPEAU\b/gi, "Sorting Hat"],
  [/\bCHOIXPEAU\b/gi, "Sorting Hat"],
  [/\bFLEURY\s*(?:&|ET)\s*BOTT\b/gi, "Flourish & Blotts"],
  [/\bRAYONS?\s+LASER\b/gi, "Heat Vision"],
  [/\bBAR\s+DE\s+MOE\b/gi, "Moe's Tavern"],
  [/\bMAISON\s+KUROMI\b/gi, "Kuromi's House"],
  [/\bMAISON\s+DE\s+/gi, "House of "],
  [/\bMAISON\b/gi, "House"],
  [/\bCOUR\s+D['’]?[ÉE]T[ÉE]\b/gi, "Summer Court"],
  [/\bCOUR\s+DE\s+PRINTEMPS\b/gi, "Spring Court"],
  [/\bCOUR\s+DE\s+NUIT\b/gi, "Night Court"],
  [/\bAVEC\s+[ÉE]MERAUDE\b/gi, "with Emerald"],
  [/\bAVEC\s+KEYBLADE\b/gi, "with Keyblade"],
  [/\bAVEC\b/gi, "with"],
  [/\bDESSIN[ÉE]E?S?\b/gi, "Sketch"],
  [/\bSALTO\b/gi, "Flip"],
  [/\bFOURGON\b/gi, "Van"],
  [/\bBENNE\s+EN\s+FEU\b/gi, "Dumpster Fire"],
  [/\b[ÉE]CHAUFFEMENT\b/gi, "Warm-Up"],
  [/\bEXT[ÉE]RIEUR\b/gi, "Away"],
  [/\bDOMICILE\b/gi, "Home"],
  [/\bPLANTES\s+FLORA\b/gi, "Pop! Flora"],
  [/\bCOLLIER\s+DE\s+PERLES\b/gi, "String of Pearls"],
  [/\bFICUS\s+LYRE\b/gi, "Fiddle Leaf Fig"],
  [/\bOLIVIER\s+DUBOIS\b/gi, "Oliver Wood"],
  [/\bPROFESSEUR\s+QUIRRELL?\b/gi, "Professor Quirrell"],
  [/\bHARRY\s+CAPE\b/gi, "Harry (Cloak)"],
  [/\bHARRY\s+LETTRE\b/gi, "Harry (Letter)"],
  [/\bS[ÉE]RIE\s+HARRY\s+POTTER\b/gi, "Harry Potter (TV)"],
  [/\bNOUVELLE\s+[ÉE]DITION\b/gi, "New Edition"],
  [/\bEXCLU(?:SIVIT[ÉE])?\b/gi, "Exclusive"],
  [/\bPOP\s+RIDES\s+DLX\b/gi, "Pop! Rides Deluxe"],
  [/\bW\/CH\b/gi, "(w/ Chase)"],
  [/\bW\/G\b/gi, "with Ginny"],
  [/\bW\/K\b/gi, "with Kuromi"],
  [/\bW\/MOE\b/gi, "with Moe"],
  [/\bMT\b/g, "(Metallic)"],
  [/\bBL\b/g, "(Bloody)"],
  [/\bET\b/gi, "&"]
];

const FRENCH_LEFTOVER_RE =
  /[éèêëàâäîïôöùûüçœ]|\b(?:chapeau|chevalier|sorcier|princesse|reine|roi|feu|glace|neige|voiture|camion|casque|bouclier|ailes|sang|rouge|bleu|noir|blanc|vert|petit|grand|dans|sans|sous|sur|pour|des|les|aux|du|la|le|un|une)\b/i;

function titleCaseFunko(str) {
  const lowerWords = new Set(["with", "of", "the", "and", "in", "on", "to", "a", "an", "for", "at", "by", "from", "w/"]);
  return normCleanText(str)
    .split(" ")
    .map((tok, idx) => {
      const m = tok.match(/^([("']*)([A-Za-z0-9'-/]+)([)"',.!?:]*)$/);
      if (!m) return tok;
      const [, pre, core, post] = m;
      const up = core.toUpperCase();
      if (INNELEC_ACRONYMS.has(up)) return pre + (up === "POP" ? "Pop!" : up) + post;
      const low = core.toLowerCase();
      if (idx > 0 && lowerWords.has(low)) return pre + low + post;
      // Preserve hyphenated and slash-separated words (e.g. Spider-Man, Frieren/Himmel)
      const cased = core
        .split(/([-\/])/)
        .map((part) => {
          if (part === "-" || part === "/") return part;
          const pu = part.toUpperCase();
          if (INNELEC_ACRONYMS.has(pu)) return pu === "POP" ? "Pop!" : pu;
          return part ? part[0].toUpperCase() + part.slice(1).toLowerCase() : "";
        })
        .join("");
      return pre + cased + post;
    })
    .join(" ")
    .replace(/Pop!+/g, "Pop!")
    .replace(/\bSpongebob\b/g, "SpongeBob")
    .replace(/\(Tv\)/g, "(TV)")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeInnelecTitleToEnglish(rawTitle) {
  let s = normCleanText(rawTitle || "");
  if (!s) return "";
  for (const [re, rep] of INNELEC_FR_EN_RULES) {
    s = s.replace(re, rep);
  }
  return titleCaseFunko(s);
}

async function translateFrenchRemainderToEnglish(title) {
  const cleaned = normalizeInnelecTitleToEnglish(title);
  if (!cleaned || !FRENCH_LEFTOVER_RE.test(cleaned)) return cleaned;
  try {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(cleaned)}&langpair=fr|en`;
    const r = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 6000);
    if (!r.ok) return cleaned;
    const data = await r.json();
    const tr = normCleanText(data?.responseData?.translatedText || "");
    if (tr && !/MYMEMORY WARNING|INVALID|QUERY LENGTH/i.test(tr) && tr.length <= cleaned.length * 2.2) {
      return titleCaseFunko(tr);
    }
  } catch (_) {}
  return cleaned;
}

function parseFrenchDateToIso(str) {
  const m = String(str || "").trim().match(/^(\d{2})\/(\d{2})\/(20\d{2})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
}

export function parseInnelecListingHtml(html) {
  const results = [];
  if (!html) return results;
  const cardRe =
    /<h3[^>]*>\s*<a\s+href="([^"]*\/produit\/[^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h3>[\s\S]{0,600}?EAN\s*:\s*(0?\d{12})/gi;
  const seenUpcs = new Set();
  let m;
  while ((m = cardRe.exec(html)) !== null) {
    const relUrl = m[1];
    const rawTitle = normCleanText(htmlToPlainText(m[2]));
    const rawEan = m[3];
    if (!rawTitle || isGenericPlaceholderTitle(rawTitle) || INNELEC_PACK_RE.test(rawTitle)) continue;

    const u12 = normalizeBarcodeToUpc12(rawEan);
    const sku = u12 ? upcToFunkoSku(u12) : null;
    if (!sku || sku < 10000 || sku > 199999 || calcUPC(sku) !== u12) continue;
    if (seenUpcs.has(u12)) continue;
    seenUpcs.add(u12);

    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 280);
    const relM = after.match(/Date de sortie\s*:\s*([\d\/.-]+)/i);
    const inEta = relM ? parseFrenchDateToIso(relM[1]) : "";

    const before = html.slice(Math.max(0, m.index - 1800), m.index);
    const imgMatches = [...before.matchAll(/src="(https:\/\/www\.innelec\.com\/media\/cache\/[^"]+)"/gi)];
    const rawImg = imgMatches.length ? imgMatches[imgMatches.length - 1][1] : "";
    const inImageUrl = rawImg && !/placeholder|no[-_]?image|default/i.test(rawImg) ? rawImg : "";

    const inUrl = relUrl.startsWith("http") ? relUrl : `https://www.innelec.com${relUrl}`;
    const inTitle = normalizeInnelecTitleToEnglish(rawTitle);

    results.push({
      upc: u12,
      patch: {
        inTitle,
        inRawTitle: rawTitle,
        inEta,
        inImageUrl,
        inUrl
      }
    });
  }
  return results;
}

async function fetchInnelec(eanDict, isFullBackfill = false) {
  const maxPages = isFullBackfill ? 13 : 7;
  const allParsed = [];
  const CONCURRENCY = 3;
  for (let page = 1; page <= maxPages; page += CONCURRENCY) {
    const batch = [];
    for (let p = page; p < page + CONCURRENCY && p <= maxPages; p++) batch.push(p);
    let hitError = false;
    const batchRes = await Promise.all(
      batch.map(async (p) => {
        try {
          const url = `https://www.innelec.com/fr_FR/marque/funko-uk-ltd?limit=120&sorting%5Brelease%5D=desc&page=${p}`;
          const r = await fetchWithTimeout(url, { headers: { "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8" } }, 15000);
          if (!r.ok) {
            if (r.status === 403 || r.status === 429) hitError = true;
            return [];
          }
          const html = await r.text();
          if (/just a moment\.\.\.|cf-browser-verification|challenge-platform/i.test(html.slice(0, 5000))) {
            hitError = true;
            return [];
          }
          return parseInnelecListingHtml(html);
        } catch (_) {
          return [];
        }
      })
    );
    for (const items of batchRes) allParsed.push(...items);
    if (hitError) break;
    if (page + CONCURRENCY <= maxPages) await sleep(150);
  }

  // Filter out repeated placeholder images across fetched pages
  const imgFreq = new Map();
  for (const it of allParsed) {
    if (it.patch.inImageUrl) imgFreq.set(it.patch.inImageUrl, (imgFreq.get(it.patch.inImageUrl) || 0) + 1);
  }
  const placeholderImgs = new Set([...imgFreq.entries()].filter(([, cnt]) => cnt >= 5).map(([u]) => u));

  const uniqueByUpc = new Map();
  for (const it of allParsed) {
    if (placeholderImgs.has(it.patch.inImageUrl)) it.patch.inImageUrl = "";
    if (!uniqueByUpc.has(it.upc)) uniqueByUpc.set(it.upc, it.patch);
  }

  let ingested = 0;
  let translatedCalls = 0;
  for (const [upc, patch] of uniqueByUpc.entries()) {
    const existing = eanDict.get(upc);
    // Keep already-translated cached English title if raw French title hasn't changed
    if (existing?.inTitle && existing?.inRawTitle === patch.inRawTitle) {
      patch.inTitle = existing.inTitle;
    } else if (FRENCH_LEFTOVER_RE.test(patch.inTitle) && translatedCalls < 30) {
      // Only call free fallback translator when no other English DB already provides a non-stub name!
      const hasOtherRealName =
        existing &&
        [existing.pfName, existing.heoTitle, existing.dsTitle, existing.dkTitle, existing.rxTitle, existing.mcTitle, existing.pbTitle].some(
          (t) => t && !isGenericPlaceholderTitle(t)
        );
      if (!hasOtherRealName) {
        patch.inTitle = await translateFrenchRemainderToEnglish(patch.inTitle);
        translatedCalls++;
      }
    }
    mergeEanDictEntry(eanDict, upc, patch);
    ingested++;
  }
  return ingested;
}

// 11. Reflexshop.hu — Hungarian retailer with open gzipped sitemap mirroring raw EU B2B Funko preorders (2027 Supreme/Ultra/Elite LEs, zero Cloudflare!)
function isValidFunkoUpc12(code) {
  const u = normalizeBarcodeToUpc12(code);
  if (!u) return false;
  const sku = upcToFunkoSku(u);
  if (!sku) return false;
  return calcUPC(sku) === u;
}

export function parseReflexshopProductHtml(html, url) {
  const raw = String(html || "");
  if (!raw || raw.length < 200) return null;

  let h1 = "";
  const h1m = raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1m) h1 = normCleanText(htmlToPlainText(h1m[1]));

  let ldName = "";
  let ldSku = "";
  let ldGtin = "";
  let ldPrice = "";

  const ldRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let lm;
  while ((lm = ldRe.exec(raw)) !== null) {
    try {
      const parsed = JSON.parse(lm[1].trim());
      const stack = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (stack.length > 0) {
        const node = stack.shift();
        if (!node || typeof node !== "object") continue;
        if (Array.isArray(node["@graph"])) stack.push(...node["@graph"]);
        const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
        if (types.some((t) => String(t || "").toLowerCase() === "product")) {
          if (!ldName && typeof node.name === "string") ldName = normCleanText(htmlToPlainText(node.name));
          if (!ldSku && node.sku) ldSku = String(node.sku).trim();
          const g = node.gtin13 || node.gtin12 || node.gtin || node.ean;
          if (!ldGtin && g) ldGtin = String(g).trim();
          const off = Array.isArray(node.offers) ? node.offers[0] : node.offers;
          if (!ldPrice && off && off.price) {
            const pVal = String(off.price).replace(/\s+/g, "");
            const cur = String(off.priceCurrency || "HUF").trim();
            if (/^\d+(?:[.,]\d+)?$/.test(pVal)) ldPrice = `${pVal} ${cur}`;
          }
        }
      }
    } catch (_) {}
  }

  let upc = "";
  if (ldGtin && isValidFunkoUpc12(ldGtin)) {
    upc = normalizeBarcodeToUpc12(ldGtin);
  }
  // Prefer authentic GS1 barcode printed in main product HTML over hand-typed store SKU (catches store SKU typos like FU91648 vs EAN 889698914680!)
  const mainHtml = raw.split(/id=["'](?:related|recommended|kapcsolodo)/i)[0] || raw;
  const foundUpcs = new Set();
  const upcRe = /\b0?(889698\d{6}|199014\d{6})\b/g;
  let bm;
  while ((bm = upcRe.exec(mainHtml)) !== null) {
    if (isValidFunkoUpc12(bm[1])) foundUpcs.add(bm[1]);
  }
  if (!upc && foundUpcs.size === 1) {
    upc = Array.from(foundUpcs)[0];
  }
  if (!upc && ldSku) {
    const sm = ldSku.match(/^F[UK](\d{5,6})$/i);
    if (sm) {
      const skuNum = Number(sm[1]);
      if (skuNum >= 10000 && skuNum <= 199999) {
        const computed = calcUPC(skuNum);
        if (computed && (foundUpcs.size === 0 || foundUpcs.has(computed))) {
          upc = computed;
        }
      }
    }
  }
  if (!upc) return null;

  const title = h1 || ldName;
  if (!title || title.length < 4 || /nem\s+található|404\s+hiba/i.test(title)) return null;

  // NOTE: Do NOT attach Reflexshop image URLs — their /img/.../FUxxxx.webp returns a blank image/gif placeholder.
  const patch = {
    rxTitle: title,
    rxUrl: url
  };
  if (ldPrice) patch.rxPriceHuf = ldPrice;
  return { upc, patch };
}

export async function fetchReflexshop(eanDict, isFullBackfill = false) {
  const SITEMAP_GZ_URL = "https://reflexshop.hu/sitemap-reflexshop_hu-1.xml.gz";
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/xml,text/xml,text/html,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,hu;q=0.7"
  };

  let xmlText = "";
  try {
    const r = await fetchWithTimeout(SITEMAP_GZ_URL, { headers }, 30000);
    if (!r.ok) {
      console.warn(`[RX] Sitemap HTTP ${r.status}`);
      return 0;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    xmlText = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  } catch (e) {
    console.warn(`[RX] Sitemap error: ${e.message}`);
    return 0;
  }

  // Raw B2B preorders on Reflexshop use uppercase "/Funko-"; also capture lowercase LE slugs just in case
  const allUrls = [];
  const seen = new Set();
  const locRe = /<loc>(https:\/\/reflexshop\.hu\/[^<]+)<\/loc>/g;
  let m;
  while ((m = locRe.exec(xmlText)) !== null) {
    const u = m[1].trim();
    const isRawB2b = /^https:\/\/reflexshop\.hu\/Funko-/i.test(u) && u.includes("/Funko-");
    const isLowerLe = /^https:\/\/reflexshop\.hu\/funko-pop-[^/]*(?:supreme|ultra|elite|grail|legendary|limited)/i.test(u);
    if (!isRawB2b && !isLowerLe) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    allUrls.push(u);
  }
  if (allUrls.length === 0) return 0;

  const knownRxUrls = new Set();
  for (const v of eanDict.values()) {
    if (v?.rxUrl) knownRxUrls.add(v.rxUrl);
  }

  // Reverse so newest URLs appended to sitemap are prioritized first
  const newestFirst = allUrls.slice().reverse();
  const maxUrls = isFullBackfill ? 1000 : 120;
  const targets = isFullBackfill
    ? newestFirst.slice(0, maxUrls)
    : newestFirst.filter((u) => !knownRxUrls.has(u)).slice(0, maxUrls);

  if (targets.length === 0) {
    console.log(`[RX] Sitemap checked (${allUrls.length} B2B URLs): 0 new URLs`);
    return 0;
  }

  const CONCURRENCY = 6;
  let idx = 0;
  let ingested = 0;
  let consecutiveBlocks = 0;
  let aborted = false;

  async function worker() {
    while (!aborted) {
      const i = idx++;
      if (i >= targets.length) break;
      const url = targets[i];
      try {
        const res = await fetchWithTimeout(url, { headers }, 12000);
        if (res.status === 403 || res.status === 429) {
          consecutiveBlocks++;
          if (consecutiveBlocks >= 5) {
            aborted = true;
            console.warn(`[RX] Repeated HTTP ${res.status}, stopping early`);
            break;
          }
          await sleep(800);
          continue;
        }
        consecutiveBlocks = 0;
        if (!res.ok) continue;
        const html = await res.text();
        const parsed = parseReflexshopProductHtml(html, url);
        if (parsed) {
          mergeEanDictEntry(eanDict, parsed.upc, parsed.patch);
          ingested++;
        }
      } catch (_) {}
      await sleep(80);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()));
  console.log(`[RX] Scanned ${Math.min(idx, targets.length)}/${targets.length} URLs (total B2B=${allUrls.length}), ingested=${ingested}`);
  return ingested;
}

// 12. Coolshop (coolshop.co.uk + coolshop.dk) — 2 open sitemap XMLs with exact 5-digit Funko SKU in URL slug (0 product page fetches, ~1.5s, zero Cloudflare!)
const COOLSHOP_ACRONYMS = new Set([
  "POP", "HP", "IMG", "SMMOT", "SWMHA", "LOTR", "FNAF", "DBZ", "JJK", "JJK3", "SLVL", "OP", "DS",
  "ACOTAR", "KPDH", "KPOP", "DH", "HK", "II", "III", "IV", "NBA", "MLB", "NFL", "NHL", "WWE", "DC",
  "SW", "2PK", "3PK", "4PK", "5PK", "CDU", "NS", "HGS3", "CONMN", "DSM1", "P250", "QS", "BND", "IF", "TYBW", "RB"
]);

export function formatCoolshopSlugTitle(rawSlug) {
  let s = String(rawSlug || "").toLowerCase().trim();
  if (!s) return "";

  let prefix = "Funko POP!";
  if (/^funko-pop-bitty-pop-|^funko-bitty-pop-/.test(s)) {
    prefix = "Funko Bitty POP!";
    s = s.replace(/^funko-(?:pop-)?bitty-pop-/, "");
  } else if (/^funko-(?:pocket-)?pop-keychain-/.test(s)) {
    prefix = "Funko POP! Keychain";
    s = s.replace(/^funko-(?:pocket-)?pop-keychain-/, "");
  } else if (/^funko-pop-mystery-minis?-/.test(s)) {
    prefix = "Funko Mystery Minis";
    s = s.replace(/^funko-pop-mystery-minis?-/, "");
  } else if (/^funko-pop-premium-/.test(s)) {
    prefix = "Funko POP! Premium";
    s = s.replace(/^funko-pop-premium-/, "");
  } else if (/^funko-pop-deluxe-/.test(s)) {
    prefix = "Funko POP! Deluxe";
    s = s.replace(/^funko-pop-deluxe-/, "");
  } else if (/^funko-pop-nooks-/.test(s)) {
    prefix = "Funko POP! Nooks";
    s = s.replace(/^funko-pop-nooks-/, "");
  } else if (/^funko-pop-moment-/.test(s)) {
    prefix = "Funko POP! Moment";
    s = s.replace(/^funko-pop-moment-/, "");
  } else if (/^funko-pop-rides-/.test(s)) {
    prefix = "Funko POP! Rides";
    s = s.replace(/^funko-pop-rides-/, "");
  } else if (/^funko-pop-super-/.test(s)) {
    prefix = "Funko POP! Super";
    s = s.replace(/^funko-pop-super-/, "");
  } else if (/^funko-pop-jumbo-/.test(s)) {
    prefix = "Funko POP! Jumbo";
    s = s.replace(/^funko-pop-jumbo-/, "");
  } else if (/^funko-pop-plus-/.test(s)) {
    prefix = "Funko POP! Plus";
    s = s.replace(/^funko-pop-plus-/, "");
  } else {
    s = s.replace(/^funko-pop-/, "");
  }

  let tokens = s.split("-").filter(Boolean);
  let isExclusive = false;
  let packTag = "";

  // Peel leading qualifiers like vinyl / excl / exclusive / 4pk
  while (tokens.length > 0) {
    const t = tokens[0];
    if (t === "vinyl" || t === "pop") {
      tokens.shift();
    } else if (t === "excl" || t === "exclusive") {
      isExclusive = true;
      tokens.shift();
    } else if (/^[2-9]pk$/.test(t) && !packTag) {
      packTag = t.toUpperCase();
      tokens.shift();
    } else {
      break;
    }
  }

  // Peel trailing variant suffixes (w-ch / wch / gw / fl / cr / trl / mt / bf / fa)
  let hasChase = false;
  let hasGlow = false;
  let hasFlocked = false;
  const extraTags = [];
  let changed = true;
  while (changed && tokens.length > 1) {
    changed = false;
    const last = tokens[tokens.length - 1];
    const prev = tokens[tokens.length - 2];
    if (prev === "w" && (last === "ch" || last === "chase")) {
      hasChase = true;
      tokens.splice(-2, 2);
      changed = true;
    } else if (last === "wch") {
      hasChase = true;
      tokens.pop();
      changed = true;
    } else if (last === "gw" || last === "glow") {
      hasGlow = true;
      tokens.pop();
      changed = true;
    } else if (last === "fl" || last === "flocked") {
      hasFlocked = true;
      tokens.pop();
      changed = true;
    } else if (/^(?:cr|trl|mt|bf|fa)$/.test(last)) {
      extraTags.unshift(last.toUpperCase());
      tokens.pop();
      changed = true;
    }
  }

  const formattedWords = tokens.map((tok) => {
    const up = tok.toUpperCase();
    if (COOLSHOP_ACRONYMS.has(up) || /^S\d{1,2}$/.test(up) || /^\d+PC$/.test(up)) return up;
    if (tok === "wsussie") return "w/ Sussie";
    return tok.charAt(0).toUpperCase() + tok.slice(1);
  });

  const parts = [prefix];
  if (packTag) parts.push(packTag);
  if (isExclusive) parts.push("Exclusive");
  if (formattedWords.length > 0) parts.push(formattedWords.join(" "));
  let title = parts.join(" ");
  if (hasChase) title += " (w/ Chase)";
  if (hasGlow) title += " (Glow-in-the-Dark)";
  if (hasFlocked) title += " (Flocked)";
  for (const tag of extraTags) title += ` (${tag})`;
  return normCleanText(title);
}

export function parseCoolshopSitemapUrl(url) {
  const u = String(url || "").trim();
  if (!/funko/i.test(u)) return null;
  const m = u.match(/\/(?:product|produkt)\/([^/]+)-(\d{5,6})\/([0-9A-Z]{6})\/?$/i);
  if (!m) return null;
  const slug = m[1];
  const sku = Number(m[2]);
  const code = m[3].toUpperCase();

  // Safeguard 1: Require modern Coolshop code starting with '2' (blocks legacy AN.../AM... archive entries)
  if (!/^2[0-9A-Z]{5}$/.test(code)) return null;
  // Safeguard 2: Reject piece-count suffixes like "-le-10000" or "-pcs-5000" and enforce realistic Funko SKU bounds
  if (/(?:^|-)(?:le|pcs|edition)$/i.test(slug)) return null;
  if (sku < 30000 || sku > 120000) return null;

  const upc = calcUPC(sku);
  if (!upc) return null;
  const title = formatCoolshopSlugTitle(slug);
  if (!title || title.length < 8) return null;

  return { sku, upc, code, patch: { csTitle: title, csUrl: u } };
}

export async function fetchCoolshop(eanDict) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/xml,text/xml,*/*;q=0.8"
  };

  // Prefer English coolshop.co.uk; also scan coolshop.dk for any Nordic-only entries
  const domains = ["https://www.coolshop.co.uk", "https://www.coolshop.dk"];
  const byUpc = new Map();

  for (const base of domains) {
    try {
      const idxRes = await fetchWithTimeout(`${base}/sitemap.xml`, { headers }, 15000);
      if (!idxRes.ok) {
        console.warn(`[CS] ${base} sitemap HTTP ${idxRes.status}`);
        continue;
      }
      const idxText = await idxRes.text();
      const subUrls = idxText.includes("<sitemapindex")
        ? Array.from(idxText.matchAll(/<loc>([^<]+)<\/loc>/gi)).map((m) => m[1].trim().replace(/&amp;/g, "&"))
        : [`${base}/sitemap.xml`];

      const xmlList = await Promise.all(
        subUrls.slice(0, 6).map(async (su) => {
          try {
            const r = await fetchWithTimeout(su, { headers }, 20000);
            if (!r.ok) return "";
            const buf = Buffer.from(await r.arrayBuffer());
            return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
          } catch (_) {
            return "";
          }
        })
      );

      for (const xml of xmlList) {
        if (!xml) continue;
        const locRe = /<loc>([^<]+)<\/loc>/gi;
        let lm;
        while ((lm = locRe.exec(xml)) !== null) {
          const parsed = parseCoolshopSitemapUrl(lm[1]);
          if (parsed && !byUpc.has(parsed.upc)) {
            byUpc.set(parsed.upc, parsed.patch);
          }
        }
      }
    } catch (e) {
      console.warn(`[CS] ${base} error: ${e.message}`);
    }
  }

  let ingested = 0;
  for (const [upc, patch] of byUpc.entries()) {
    mergeEanDictEntry(eanDict, upc, patch);
    ingested++;
  }
  console.log(`[CS] Coolshop sitemap parsed: ingested=${ingested} SKU-matched Funko entries`);
  return ingested;
}

// ===================== FUNKO.COM PARSER =====================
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
    while ((m = re.exec(body)) !== null) set.add(Number(m[1]));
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
    return { rec: uncreated, diffs: [], isNew404: false, newlyAddedImages: [] };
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
      isNew404: false,
      newlyAddedImages: []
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
  const descMeta = extractMetadataFromLongDescription(descText);

  const rawLoyaltyFlag = p.loyaltyExclusiveFlag && p.loyaltyExclusiveFlag !== "null" ? normCleanText(p.loyaltyExclusiveFlag) : "";
  const loyaltyFlag = (isRegularStoreOrExclusiveFlag(rawLoyaltyFlag) ? "" : rawLoyaltyFlag) || descMeta.limitedTier || "";
  const pieceCount =
    typeof p.loyaltyExclusivePieceCount === "number" && p.loyaltyExclusivePieceCount > 0
      ? p.loyaltyExclusivePieceCount
      : descMeta.pieceCount || null;
  const generalFlag = p.flag && p.flag !== "null" ? normCleanText(p.flag) : "";
  const hasTrueLimitedGeneralFlag =
    /supreme|legendary|grail|ultra|royalty|limited/i.test(generalFlag) && !isRegularStoreOrExclusiveFlag(generalFlag);
  const isRetailExclusiveOnly =
    !pieceCount &&
    !loyaltyFlag &&
    !hasTrueLimitedGeneralFlag &&
    !/limited edition/i.test(p.series || "") &&
    (isRegularStoreOrExclusiveFlag(generalFlag) ||
      isRegularStoreOrExclusiveFlag(rawLoyaltyFlag) ||
      /^retail(?:er)?\s+exclusives?$/i.test(normCleanText(p.exclusivity || "")));

  const isLimited =
    !isRetailExclusiveOnly &&
    Boolean(
      pieceCount ||
        loyaltyFlag ||
        (p.isRetailerLEProduct && (pieceCount || loyaltyFlag || hasTrueLimitedGeneralFlag)) ||
        p.isLoyaltyExclusive ||
        p.isFeaturedAccessLoyaltyExclusive ||
        p.isInstantAccessLoyaltyExclusive ||
        p.isSweepstakeLoyaltyExclusive ||
        p.isSweepstakesV2 ||
        hasTrueLimitedGeneralFlag ||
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

  const officialName =
    cleanFunkoOfficialName(p.productName) ||
    cleanFunkoOfficialName(p.productTitle) ||
    extractNameFromShortDescription(p.shortDescription);
  const wasTrackedBefore = Boolean(prevRec && isDb404Kind(prevRec.kind));

  const rec = {
    sku,
    kind: "404_plain",
    httpStatus: 200,
    online: Boolean(p.online),
    wentLiveFrom404: Boolean(p.online && wasTracked404),
    ...(prevRec?.eu ? { eu: prevRec.eu } : {}),
    inSitemap: Boolean(inSitemap),
    name: officialName,
    boxNumber: normCleanText(p.boxNumber || ""),
    series: normCleanText(p.series || ""),
    license: normCleanText(p.license || ""),
    sublicense: normCleanText(p.sublicense || ""),
    fandom: normCleanText(p.fandom || ""),
    category: normCleanText(p.primaryCategory?.displayName || ""),
    priceFormatted: salesPriceFmt,
    priceValue: salesPriceVal,
    isLimited,
    loyaltyExclusiveFlag: loyaltyFlag,
    loyaltyExclusivePieceCount: pieceCount,
    flag: generalFlag,
    exclusivity: normCleanText(p.exclusivity || ""),
    retailerName: normCleanText(p.retailerName || "") || descMeta.retailerName || "",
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
    firstSeenAt: wasTrackedBefore ? prevRec?.firstSeenAt || prevRec?.checkedAt || now : now,
    changeLog: Array.isArray(prevRec?.changeLog) ? prevRec.changeLog.slice() : [],
    checkedAt: now
  };

  const cachedEan = upc ? eanDict.get(upc) : null;
  if (cachedEan) applyEanEntryToRecord(rec, cachedEan);
  const hadDescFallbackName = Boolean(prevRec?.name && descMeta.nameHint && prevRec.name === descMeta.nameHint);
  if (!rec.name && descMeta.nameHint && (!rec.eanName || hadDescFallbackName)) {
    rec.name = descMeta.nameHint;
  }
  normalizeRecordKind(rec);

  const isBrandNew404 = !prevRec || prevRec.kind === "uncreated_404";
  const prevImagesSet = new Set(Array.isArray(prevRec?.images) ? prevRec.images : []);
  const newlyAddedImages = isBrandNew404
    ? photos.slice()
    : prevRec?.seededFromHtml && prevRec.hasPhotos
    ? []
    : photos.filter((u) => !prevImagesSet.has(u));

  const diffs = detectRecordUpdates(prevRec, rec);
  return { rec, diffs, isNew404: isBrandNew404, newlyAddedImages };
}

// ===================== TELEGRAM MULTI-SUBSCRIBER & ALBUM NOTIFIER =====================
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
  if (!force && Date.now() - lastRecipientsSyncAt < 5000) return Array.from(activeRecipients);
  lastRecipientsSyncAt = Date.now();
  try {
    const r = await fetchWithTimeout(
      SUBSCRIBERS_API_URL,
      { headers: { Authorization: `Bearer ${WORKER_API_SECRET}`, Accept: "application/json" } },
      12000
    );
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j?.subscribers)) {
        activeRecipients.clear();
        for (const id of STATIC_CHAT_IDS) activeRecipients.add(String(id));
        for (const id of j.subscribers) {
          if (id !== undefined && id !== null && String(id).trim()) activeRecipients.add(String(id).trim());
        }
      }
    }
  } catch (e) {
    console.warn(`[TG] Could not fetch subscribers from Worker: ${e.message}`);
  }
  return Array.from(activeRecipients);
}

async function pushLiveEventToWorker(entry) {
  if (DRY_RUN || !SUBSCRIBERS_API_URL || !WORKER_API_SECRET || !entry) return;
  try {
    const eventUrl = SUBSCRIBERS_API_URL.replace(/\/subscribers\/?$/, "/event");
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
        headers: { Authorization: `Bearer ${WORKER_API_SECRET}`, "Content-Type": "application/json" },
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
        return { ok: false };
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

  const targets = opts.adminOnly ? (ADMIN_CHAT_ID ? [ADMIN_CHAT_ID] : []) : await refreshRecipients(false);

  if (DRY_RUN) {
    for (const chunk of chunks) {
      console.log(`\n--- [DRY-RUN TELEGRAM TEXT -> ${targets.length || 1} chat(s)] ---\n${chunk}\n-------------------------------`);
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

async function downloadImageBlob(imgUrl) {
  try {
    const fetchUrl = imgUrl.includes("funko.com/dw/image") ? `${imgUrl}?sw=1000&sh=1000` : imgUrl;
    const r = await fetchWithTimeout(fetchUrl, {}, 15000);
    if (!r.ok) return null;
    const arrBuf = await r.arrayBuffer();
    const ct = r.headers.get("content-type") || "image/jpeg";
    const ext = ct.includes("png") ? "png" : "jpg";
    return { blob: new Blob([arrBuf], { type: ct }), ext, url: imgUrl };
  } catch (_) {
    return null;
  }
}

function trimSafeHtmlCaption(captionHtml, maxVisibleChars = 950) {
  const visibleLen = (s) => decodeHtmlEntities(String(s || "").replace(/<[^>]+>/g, "")).length;
  if (visibleLen(captionHtml) <= maxVisibleChars) return captionHtml;
  const lines = String(captionHtml || "").split("\n");
  const kept = [];
  let acc = 0;
  for (const line of lines) {
    const len = visibleLen(line) + (kept.length > 0 ? 1 : 0);
    if (acc + len > maxVisibleChars) break;
    kept.push(line);
    acc += len;
  }
  return kept.join("\n");
}

// Attaches ALL newly appeared images (1 -> sendPhoto; 2..10 -> sendMediaGroup album!) with file_id caching across subscribers
export async function sendTelegramImagesPost(imgUrls, captionHtml) {
  const uniqueUrls = Array.from(new Set((imgUrls || []).filter(Boolean))).slice(0, 10);
  const targets = await refreshRecipients(false);

  if (DRY_RUN) {
    console.log(
      `\n--- [DRY-RUN TELEGRAM MEDIA (${uniqueUrls.length} img) -> ${targets.length || 1} chat(s)] ---\nIMAGES: ${uniqueUrls.join(", ")}\n${captionHtml}\n-------------------------------`
    );
    return true;
  }
  if (!TG_BOT_TOKEN || targets.length === 0) return false;
  if (uniqueUrls.length === 0) {
    await sendTelegramText(captionHtml, true);
    return true;
  }

  const downloaded = (await Promise.all(uniqueUrls.map(downloadImageBlob))).filter(Boolean);
  const shortCap = trimSafeHtmlCaption(captionHtml, 950);

  // Case A: 2..10 images -> Telegram Album (sendMediaGroup) so ALL new photos appear in ONE post!
  if (downloaded.length >= 2) {
    let cachedFileIds = null;
    let anySent = false;

    for (const chatId of targets) {
      if (cachedFileIds && cachedFileIds.length === downloaded.length) {
        const mediaArr = cachedFileIds.map((fid, idx) =>
          idx === 0 ? { type: "photo", media: fid, caption: shortCap, parse_mode: "HTML" } : { type: "photo", media: fid }
        );
        const res = await tgApiJson("sendMediaGroup", { chat_id: chatId, media: mediaArr });
        if (res?.ok) anySent = true;
        await sleep(150);
        continue;
      }

      for (let attempt = 1; attempt <= 2; attempt++) {
        const fd = new FormData();
        fd.append("chat_id", chatId);
        const mediaMeta = downloaded.map((d, idx) => {
          const field = `photo${idx}`;
          fd.append(field, d.blob, `funko_${idx + 1}.${d.ext}`);
          return idx === 0
            ? { type: "photo", media: `attach://${field}`, caption: shortCap, parse_mode: "HTML" }
            : { type: "photo", media: `attach://${field}` };
        });
        fd.append("media", JSON.stringify(mediaMeta));

        try {
          const tgRes = await fetchWithTimeout(
            `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMediaGroup`,
            { method: "POST", body: fd },
            35000
          );
          const tgJson = await tgRes.json().catch(() => ({ ok: false }));
          if (tgJson.ok && Array.isArray(tgJson.result)) {
            anySent = true;
            const fids = tgJson.result
              .map((m) => (Array.isArray(m?.photo) && m.photo.length > 0 ? m.photo[m.photo.length - 1].file_id : ""))
              .filter(Boolean);
            if (fids.length === downloaded.length) cachedFileIds = fids;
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
      await sleep(targets.length > 1 ? 200 : 1200);
    }

    if (anySent) {
      if (targets.length > 1) await sleep(950);
      return true;
    }
  }

  // Case B: 1 image -> sendPhoto
  if (downloaded.length === 1) {
    const d = downloaded[0];
    let cachedFileId = "";
    let anySent = false;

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
        fd.append("photo", d.blob, `funko.${d.ext}`);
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
            if (Array.isArray(sizes) && sizes.length > 0) cachedFileId = sizes[sizes.length - 1].file_id || "";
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

  // Fallback to text with clickable image links
  const photoLinks = uniqueUrls.map((u, i) => `<a href="${escHtml(u)}">Фото ${i + 1}</a>`).join(" · ");
  await sendTelegramText(`${captionHtml}\nФото: ${photoLinks}`, false);
  return true;
}

// Clear, immediately scannable Russian post format — puts WHAT CHANGED right at the top!
export function formatAlertCard(event) {
  const r = event.rec;
  const changes = event.changes || [];
  const notes = event.notes || [];
  const nameDiffObj = changes.find((c) => c.field === "Имя");
  const hasNameDiff = Boolean(nameDiffObj);

  let headline = "ОБНОВИЛИСЬ ДАННЫЕ КАРТОЧКИ (404)";
  if (event.type === "new_photo_leak") headline = "НОВЫЙ СЛИВ С ОФИЦИАЛЬНЫМ ФОТО (404)";
  else if (event.type === "got_photos") headline = "ЗАГРУЖЕНЫ ОФИЦИАЛЬНЫЕ ФОТО (404)";
  else if (event.type === "went_live") headline = "ФИГУРКА ВЫШЛА НА САЙТ FUNKO.COM";
  else if (event.type === "eu_buyable") headline = "МОЖНО КУПИТЬ В ЕВРОПЕ (FUNKO EU)";
  else if (event.type === "eu_live") headline = "СТРАНИЦА ОТКРЫЛАСЬ В ЕВРОПЕ (FUNKO EU)";
  else if (event.type === "eu_drop") headline = "НАЗНАЧЕН СТАРТ ПРОДАЖ В ЕВРОПЕ (FUNKO EU)";
  else if (event.type === "eu_update") headline = "НОВЫЕ ДАННЫЕ В ЕВРОПЕ (FUNKO EU)";
  else if (event.type === "limited_update") headline = "ЛИМИТИРОВАННАЯ ФИГУРКА / ТИРАЖ (404)";
  else if (event.type === "new_series_figure") headline = `НОВАЯ СЕРИЯ НА FUNKO: ${r.series || "БЕЗ НАЗВАНИЯ"} (404)`;
  else if (event.type === "new_figure_in_series") headline = "НОВАЯ СКОРАЯ ФИГУРКА В БАЗЕ (404)";
  else if (event.type === "ean_unlocked") headline = "РАСКРЫТО НАЗВАНИЕ ЧЕРЕЗ БАЗЫ EAN (404)";
  else if (event.type === "field_update" && hasNameDiff) {
    headline = nameDiffObj?.before && nameDiffObj.before !== "не было"
      ? "ОБНОВЛЕНО ОФИЦИАЛЬНОЕ ИМЯ (404)"
      : "ДОБАВЛЕНО НАЗВАНИЕ ФИГУРКИ (404)";
  }
  else if (event.type === "new_extra_data") headline = "НОВАЯ 404-КАРТОЧКА С ДАННЫМИ";

  const displayTitle = r.name || r.eanName || (r.series ? `${r.series} (имя пока скрыто)` : `Скрытая карточка SKU ${r.sku}`);
  const lines = [];

  lines.push(`<b>${escHtml(headline)}</b>`);
  lines.push(`<b>${escHtml(displayTitle)}</b>`);

  // Put "Что изменилось" FIRST so the reader understands the update in 1 second!
  if (changes.length > 0 || notes.length > 0) {
    lines.push("");
    lines.push("<b>Что изменилось:</b>");
    if (changes.length > 0) {
      for (const c of changes.slice(0, 6)) {
        if (c.before && c.after && c.before !== "не было" && c.before !== "скрыто на Funko") {
          lines.push(`• <b>${escHtml(c.field)}:</b> ${escHtml(c.before)} -&gt; <b>${escHtml(c.after)}</b>`);
        } else if (c.after) {
          lines.push(`• <b>${escHtml(c.field)}:</b> <b>${escHtml(c.after)}</b> <i>(ранее: ${escHtml(c.before || "пусто")})</i>`);
        } else {
          lines.push(`• ${escHtml(c.summary)}`);
        }
      }
    } else {
      for (const n of notes.slice(0, 6)) lines.push(`• ${escHtml(n)}`);
    }
  }

  lines.push("");
  lines.push("<b>Данные карточки:</b>");
  const box = r.boxNumber || r.eanBoxNumber;
  const price = r.priceFormatted && r.priceFormatted !== "—" ? r.priceFormatted : r.eanEurPrice || r.eanWholesaleUsd;
  lines.push(
    `• Номер SKU: <code>${r.sku}</code>${box ? ` · Коробка: <b>#${escHtml(box)}</b>` : ""}${price ? ` · Цена${r.eu?.price ? " US" : ""}: <b>${escHtml(price)}</b>` : ""}${r.eu?.price ? ` · Цена EU: <b>${escHtml(r.eu.price)}</b>` : ""}`
  );
  if (r.eu && (r.eu.price || r.eu.flag || r.eu.online || r.eu.dropText)) {
    const euBits = [
      r.eu.buyable ? (r.eu.preorder ? "предзаказ открыт" : "в продаже") : r.eu.online ? "страница открыта, купить нельзя" : "страница закрыта",
      r.eu.flag,
      r.eu.dropText ? `старт ${r.eu.dropText}` : ""
    ].filter(Boolean);
    lines.push(`• Европа: ${escHtml(euBits.join(" · "))}`);
  }

  if (r.series || r.license) {
    const showLic = r.license && r.license.toLowerCase() !== (r.series || "").toLowerCase();
    lines.push(
      `• Серия: <b>${escHtml(r.series || "—")}</b>${showLic ? ` (${escHtml(r.license)}${r.sublicense ? " / " + escHtml(r.sublicense) : ""})` : ""}`
    );
  }

  const trueLimFlag = !isRegularStoreOrExclusiveFlag(r.loyaltyExclusiveFlag)
    ? r.loyaltyExclusiveFlag
    : !isRegularStoreOrExclusiveFlag(r.flag) && r.isLimited
    ? r.flag
    : "";
  if (r.isLimited || trueLimFlag || r.loyaltyExclusivePieceCount) {
    const flagStr = (trueLimFlag || "LIMITED").toUpperCase();
    const pcsStr = r.loyaltyExclusivePieceCount ? ` — тираж ${r.loyaltyExclusivePieceCount.toLocaleString("ru-RU")} шт.` : "";
    lines.push(`• Лимитка: <b>${escHtml(flagStr)}${pcsStr}</b>`);
  }

  const effectiveExcl =
    r.exclusivity ||
    r.retailerName ||
    (/exclusive/i.test(r.flag || "") && !/limited/i.test(r.flag || "") ? r.flag : "");
  if (effectiveExcl) {
    lines.push(`• Эксклюзив: ${escHtml(effectiveExcl)}`);
  }

  if (r.dropInfo || r.preSaleDate) {
    lines.push(`• Дата выхода: <b>${escHtml(r.dropInfo || r.preSaleDate)}</b>`);
  }

  const hints = [];
  if (r.isChase || r.eanHasChaseHint) hints.push("Chase");
  if (r.eanHasGitdHint) hints.push("Glow-in-the-Dark");
  if (r.eanHasFlockedHint) hints.push("Flocked");
  if (r.hasOctane5) hints.push("Octane5");
  if (r.figureHeight) hints.push(`высота ${r.figureHeight}`);
  if (hints.length > 0) lines.push(`• Детали: ${escHtml(hints.join(", "))}`);

  const b2b = [];
  if (r.eanExactEta) b2b.push(`ETA ${escHtml(r.eanExactEta)}`);
  if (r.eanWholesaleUsd) b2b.push(`опт США ${escHtml(r.eanWholesaleUsd)}`);
  if (r.eanEurPrice) b2b.push(`ЕС ${escHtml(r.eanEurPrice)}`);
  if (b2b.length > 0) {
    lines.push(`• Базы EAN (${escHtml((r.eanSources || []).join(", "))}): ${b2b.join(" · ")}`);
  }

  if (!r.name && r.eanName) {
    lines.push(`<i>На Funko имя ещё скрыто — взято из ${escHtml((r.eanSources || []).join(", "))}</i>`);
  }

  const ean13 = r.ean13 || calcEAN13(r.sku);
  lines.push("");
  lines.push(`<b>Коды:</b> <code>FU${r.sku}</code> · <code>FK${r.sku}</code> · EAN <code>${escHtml(ean13 || r.upc)}</code>`);

  const links = [];
  links.push(`<a href="${escHtml(r.pdpLink || `${FUNKO_ORIGIN}/${r.sku}.html`)}">${r.wentLiveFrom404 ? "Страница на Funko" : "Страница 404"}</a>`);
  links.push(`<a href="${FUNKO_ORIGIN}/on/demandware.store/${SITE_PATH}/Product-Variation?pid=${r.sku}">JSON</a>`);
  if (r.eu?.online && r.eu.url) links.push(`<a href="${escHtml(r.eu.url)}">Страница EU</a>`);
  if (r.eu) links.push(`<a href="${FUNKO_ORIGIN}/on/demandware.store/${EU_SITE_PATH}/Product-Variation?pid=${r.sku}">JSON EU</a>`);
  if (r.images && r.images.length > 0) {
    r.images.slice(0, 4).forEach((u, idx) => links.push(`<a href="${escHtml(u)}">Фото ${idx + 1}</a>`));
  }
  if (r.eanLinks?.heo) links.push(`<a href="${escHtml(r.eanLinks.heo)}">Heo</a>`);
  if (r.eanLinks?.dsmodellismo) links.push(`<a href="${escHtml(r.eanLinks.dsmodellismo)}">DSModellismo</a>`);
  if (r.eanLinks?.mysterycollective) links.push(`<a href="${escHtml(r.eanLinks.mysterycollective)}">MysteryCollective</a>`);
  if (r.eanLinks?.pokebreak) links.push(`<a href="${escHtml(r.eanLinks.pokebreak)}">Pokebreak</a>`);
  if (r.eanLinks?.innelec) links.push(`<a href="${escHtml(r.eanLinks.innelec)}">Innelec</a>`);
  if (r.eanLinks?.dobreknihy) links.push(`<a href="${escHtml(r.eanLinks.dobreknihy)}">Dobré-Knihy</a>`);
  if (r.eanLinks?.reflexshop) links.push(`<a href="${escHtml(r.eanLinks.reflexshop)}">Reflexshop</a>`);
  if (r.eanLinks?.palletfly) links.push(`<a href="${escHtml(r.eanLinks.palletfly)}">Palletfly</a>`);
  lines.push(`<b>Ссылки:</b> ${links.join(" · ")}`);

  const newImgs = Array.isArray(event.newImages) && event.newImages.length > 0 ? event.newImages : [];
  const imgUrls =
    newImgs.length > 0
      ? newImgs.slice(0, 10)
      : r.hasPhotos && Array.isArray(r.images) && r.images.length > 0
      ? [r.images[0]]
      : r.eanImageUrl
      ? [r.eanImageUrl]
      : [];

  return { caption: lines.join("\n"), imgUrls };
}

export function formatBoxOnlySummary(boxUpdates) {
  if (!Array.isArray(boxUpdates) || boxUpdates.length === 0) return "";
  const sorted = [...boxUpdates].sort((a, b) => b.sku - a.sku);
  const lines = [];
  lines.push(`<b>ИЗМЕНЕНИЯ ТОЛЬКО НОМЕРА КОРОБКИ ЗА ПРОХОД (${sorted.length} шт.)</b>`);
  lines.push("<i>У этих карточек обновился только номер коробки — собраны в один список в конце:</i>");
  lines.push("");

  for (const b of sorted.slice(0, 70)) {
    const label = b.name || (b.series ? `${b.series}` : `SKU ${b.sku}`);
    lines.push(
      `• <code>${b.sku}</code> <b>${escHtml(label)}</b>: ${escHtml(b.before || "пусто")} -&gt; <b>${escHtml(b.after)}</b> (<a href="${FUNKO_ORIGIN}/${b.sku}.html">404</a>)`
    );
  }
  if (sorted.length > 70) {
    lines.push(`<i>... и ещё ${sorted.length - 70} шт. (полный список доступен в HTML-сводке /day)</i>`);
  }
  return lines.join("\n");
}

export function formatOverflowDigest(overflowEvents) {
  if (!Array.isArray(overflowEvents) || overflowEvents.length === 0) return "";
  const lines = [];
  lines.push(`<b>ДОПОЛНИТЕЛЬНЫЕ ОБНОВЛЕНИЯ ЗА ПРОХОД (${overflowEvents.length} шт.)</b>`);
  lines.push("<i>Массовые добавления сгруппированы по сериям, чтобы ничего не потерялось:</i>");
  lines.push("");

  const groups = new Map();
  for (const ev of overflowEvents) {
    const r = ev.rec || {};
    const serKey = normCleanText(r.series) || "Без серии";
    let g = groups.get(serKey);
    if (!g) {
      g = { series: serKey, items: [], hasNewSeries: false, hasImportant: false };
      groups.set(serKey, g);
    }
    if (ev.isNewSeries || ev.type === "new_series_figure") g.hasNewSeries = true;
    if (r.hasPhotos || r.isLimited || r.name || r.eanName) g.hasImportant = true;
    g.items.push(ev);
  }

  const sortedGroups = Array.from(groups.values()).sort((a, b) => {
    if (a.hasNewSeries !== b.hasNewSeries) return a.hasNewSeries ? -1 : 1;
    if (a.hasImportant !== b.hasImportant) return a.hasImportant ? -1 : 1;
    return b.items.length - a.items.length;
  });

  for (const g of sortedGroups) {
    const skus = g.items.map((x) => Number(x.rec?.sku || 0)).filter(Boolean);
    const minSku = skus.length ? Math.min(...skus) : 0;
    const maxSku = skus.length ? Math.max(...skus) : 0;
    const tag = g.hasNewSeries ? " [НОВАЯ СЕРИЯ]" : "";

    if (g.items.length > 3 && !g.hasImportant) {
      const rangeText = minSku === maxSku ? `SKU ${minSku}` : `SKU ${minSku}–${maxSku}`;
      lines.push(`• <b>${escHtml(g.series)}</b>${tag} — <b>${g.items.length} шт.</b> (${rangeText})`);
    } else {
      for (const ev of g.items.slice(0, 12)) {
        const r = ev.rec || {};
        const label = r.name || r.eanName || r.series || `SKU ${r.sku}`;
        const note = ev.notes?.[0] ? ` — ${ev.notes[0]}` : "";
        lines.push(`• <code>${r.sku}</code> <b>${escHtml(label)}</b>${ev.isNewSeries ? " <b>[НОВАЯ СЕРИЯ]</b>" : ""}${escHtml(note)}`);
      }
      if (g.items.length > 12) {
        lines.push(`  <i>... и ещё ${g.items.length - 12} шт. в серии «${escHtml(g.series)}» (SKU ${minSku}–${maxSku})</i>`);
      }
    }
  }

  return lines.join("\n");
}

// ===================== DISJOINT 11-WORKER PLANNER (ZERO OVERLAP!) =====================
export function buildDisjoint11WorkerPlan(itemsMap, sitemapSet, rangeStart, rangeEnd, totalRangeShards = 10, euShards = 0) {
  const assigned = new Set();

  // Shard 11: Imminent-photo watcher — ALL tracked 404 items that ALREADY HAVE A NAME (Funko name first, then EAN name) and NO Funko photos yet!
  const funkoNamedNoPhoto = [];
  const eanNamedNoPhoto = [];

  const inRange = (sku) => sku >= rangeStart && sku <= rangeEnd;
  for (const r of itemsMap.values()) {
    if (!inRange(r.sku)) continue;
    if (!isDb404Kind(r.kind) || r.online || r.kind === "went_live" || r.hasPhotos) continue;
    if (normCleanText(r.name)) {
      funkoNamedNoPhoto.push(r.sku);
    } else if (normCleanText(r.eanName)) {
      eanNamedNoPhoto.push(r.sku);
    }
  }
  funkoNamedNoPhoto.sort((a, b) => b - a);
  eanNamedNoPhoto.sort((a, b) => b - a);

  const shard11Skus = [...funkoNamedNoPhoto, ...eanNamedNoPhoto];
  for (const sku of shard11Skus) assigned.add(sku);

  // Remaining candidates in [rangeStart..rangeEnd] — strictly excluding all Shard 11 SKUs, live sitemap SKUs (unless tracked 404), and already_live
  const remaining = [];
  for (let sku = rangeEnd; sku >= rangeStart; sku--) {
    if (assigned.has(sku)) continue;
    const prev = itemsMap.get(sku);
    const wasTracked404 = Boolean(prev && isDb404Kind(prev.kind) && !prev.online);
    if (prev?.kind === "went_live" && prev.online) continue; // out in the US: announced once, not checked again
    if (sitemapSet.has(sku) && !wasTracked404) continue;
    if (prev && prev.kind === "already_live") continue;
    remaining.push(sku);
    assigned.add(sku);
  }

  // Divide remaining candidates EQUALLY across Shards 1..10
  const shards = {};
  const totalRem = remaining.length;
  const baseChunk = Math.floor(totalRem / totalRangeShards);
  const extra = totalRem % totalRangeShards;
  let offset = 0;

  for (let s = 1; s <= totalRangeShards; s++) {
    const size = baseChunk + (s <= extra ? 1 : 0);
    const slice = remaining.slice(offset, offset + size);
    offset += size;

    const hi = slice.length > 0 ? slice[0] : 0;
    const lo = slice.length > 0 ? slice[slice.length - 1] : 0;

    // Inside this shard's exclusive slice, put tracked 404_extra_data / limited items without photos first
    const hotInSlice = [];
    const restInSlice = [];
    for (const sku of slice) {
      const prev = itemsMap.get(sku);
      if (prev && isDb404Kind(prev.kind) && !prev.hasPhotos && (prev.kind === "404_extra_data" || prev.isLimited)) {
        hotInSlice.push(sku);
      } else {
        restInSlice.push(sku);
      }
    }

    shards[String(s)] = {
      id: s,
      role: "range_shard",
      label: slice.length > 0 ? `Поток ${s}/${totalRangeShards} (${lo}–${hi}, ${slice.length} шт.)` : `Поток ${s}/${totalRangeShards} (пусто)`,
      rangeSpan: [lo, hi],
      skus: [...hotInSlice, ...restInSlice]
    };
  }

  const hotShardId = String(totalRangeShards + 1);
  shards[hotShardId] = {
    id: totalRangeShards + 1,
    role: "imminent_photos",
    label: `Поток ${hotShardId} — Ожидание фото для карточек с именем (Funko: ${funkoNamedNoPhoto.length}, EAN: ${eanNamedNoPhoto.length}, всего ${shard11Skus.length} шт.)`,
    funkoNamedCount: funkoNamedNoPhoto.length,
    eanNamedCount: eanNamedNoPhoto.length,
    skus: shard11Skus
  };

  // Europe shards: the same SKU may be in a US shard too — no conflict, they write only rec.eu
  const euSkus = Array.from(itemsMap.values())
    .filter((r) => inRange(r.sku) && isEuHotRecord(r))
    .sort((a, b) => Number(Boolean(b.eu?.dropAt || b.eu?.flag)) - Number(Boolean(a.eu?.dropAt || a.eu?.flag)) || b.sku - a.sku)
    .map((r) => r.sku);
  for (let e = 0; e < euShards; e++) {
    const id = totalRangeShards + 2 + e;
    const skus = euSkus.filter((_, idx) => idx % euShards === e);
    shards[String(id)] = { id, role: "eu_watch", label: `Поток ${id} — Европа ${e + 1}/${euShards} (${skus.length} шт.)`, skus };
  }

  return {
    createdAt: new Date().toISOString(),
    range: [rangeStart, rangeEnd],
    totalRangeShards,
    hotShardId: Number(hotShardId),
    totalAssignedSkus: assigned.size,
    shards
  };
}

// ===================== LIVE ALERT STREAMER ENGINE =====================
function createLiveAlertManager(isInitialBaseline) {
  const alertsMap = new Map();
  const historyEvents = [];
  const boxOnlyUpdates = [];
  const overflowAlerts = [];
  const liveTgQueue = [];
  const sentNotesBySku = new Map();
  const seriesPlainSentCount = new Map();
  let liveSentCount = 0;
  let highPrioritySentCount = 0;
  let tgDrainingPromise = null;

  const PRIORITY = {
    eu_buyable: 110,
    eu_live: 106,
    eu_drop: 104,
    eu_update: 70,
    new_photo_leak: 100,
    got_photos: 95,
    went_live: 90,
    limited_update: 85,
    new_series_figure: 80,
    field_update: 75,
    ean_unlocked: 65,
    new_extra_data: 60,
    new_figure_in_series: 55
  };

  function kickDrain() {
    if (tgDrainingPromise || isInitialBaseline) return;
    if (!DRY_RUN && (!TG_BOT_TOKEN || activeRecipients.size === 0)) return;
    tgDrainingPromise = (async () => {
      while (liveTgQueue.length > 0) {
        const ev = liveTgQueue.shift();
        try {
          const { caption, imgUrls } = formatAlertCard(ev);
          if (imgUrls.length > 0) {
            await sendTelegramImagesPost(imgUrls, caption);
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

  async function drain() {
    while (liveTgQueue.length > 0 || tgDrainingPromise) {
      kickDrain();
      if (tgDrainingPromise) await tgDrainingPromise;
    }
  }

  function recordBoxOnlyChange(sku, rec, diffObj) {
    if (isInitialBaseline) return;
    const item = {
      sku,
      name: rec.name || rec.eanName || "",
      series: rec.series || "",
      before: diffObj.before || "пусто",
      after: diffObj.after || `#${rec.boxNumber}`,
      summary: diffObj.summary
    };
    boxOnlyUpdates.push(item);
    const histEntry = buildHistoryEntry(sku, "box_only_update", rec, [diffObj.summary], [diffObj], [], false);
    historyEvents.push(histEntry);
    pushLiveEventToWorker(histEntry);
  }

  function registerAlert(sku, type, rec, notes, changes = [], newImages = [], isNewSeries = false) {
    const cleanNotes = Array.isArray(notes) ? notes.filter(Boolean) : [];
    const prev = alertsMap.get(sku);
    if (!prev) {
      alertsMap.set(sku, { type, rec, notes: [...cleanNotes], changes: [...changes], newImages: [...newImages], isNewSeries });
    } else {
      const mergedNotes = Array.from(new Set([...prev.notes, ...cleanNotes]));
      const bestType = (PRIORITY[type] || 0) > (PRIORITY[prev.type] || 0) ? type : prev.type;
      alertsMap.set(sku, {
        type: bestType,
        rec,
        notes: mergedNotes,
        changes: [...prev.changes, ...changes],
        newImages: Array.from(new Set([...prev.newImages, ...newImages])),
        isNewSeries: prev.isNewSeries || isNewSeries
      });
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

    const freshChanges = changes.filter((c) => freshNotes.includes(c.summary));
    const recSnap = {
      ...rec,
      images: Array.isArray(rec.images) ? [...rec.images] : [],
      eanSources: Array.isArray(rec.eanSources) ? [...rec.eanSources] : [],
      eanLinks: rec.eanLinks ? { ...rec.eanLinks } : {}
    };

    const histEntry = buildHistoryEntry(sku, type, recSnap, freshNotes, freshChanges, newImages, isNewSeries);
    historyEvents.push(histEntry);
    pushLiveEventToWorker(histEntry);

    const evObj = { type, rec: recSnap, notes: freshNotes, changes: freshChanges, newImages: [...newImages], isNewSeries };
    const isHighPriority = Boolean(
      isNewSeries ||
        type === "new_series_figure" ||
        type === "new_photo_leak" ||
        type === "got_photos" ||
        type === "went_live" ||
        type === "eu_buyable" ||
        type === "eu_live" ||
        type === "eu_drop" ||
        type === "limited_update"
    );

    // Prevent bulk unnamed 404_plain dumps in a single series (e.g. 300x NFL) from starving other series!
    let throttledBySeriesFlood = false;
    if ((type === "new_series_figure" || type === "new_figure_in_series") && !recSnap.name && !recSnap.eanName && !recSnap.hasPhotos) {
      const sKey = normalizeSeriesKey(recSnap.series) || "__noseries__";
      const sentInSeries = seriesPlainSentCount.get(sKey) || 0;
      if (!isHighPriority && sentInSeries >= MAX_PLAIN_PER_SERIES) {
        throttledBySeriesFlood = true;
      } else {
        seriesPlainSentCount.set(sKey, sentInSeries + 1);
      }
    }

    if (isHighPriority && highPrioritySentCount < MAX_HIGH_PRIORITY_ALERTS) {
      highPrioritySentCount++;
      liveSentCount++;
      liveTgQueue.push(evObj);
      kickDrain();
    } else if (!throttledBySeriesFlood && liveSentCount < MAX_INDIVIDUAL_ALERTS) {
      liveSentCount++;
      liveTgQueue.push(evObj);
      kickDrain();
    } else {
      overflowAlerts.push(evObj);
    }
  }

  return {
    alertsMap,
    historyEvents,
    boxOnlyUpdates,
    overflowAlerts,
    registerAlert,
    recordBoxOnlyChange,
    drain,
    getLiveSentCount: () => liveSentCount
  };
}

// ===================== CORE FUNKO SCAN LOOP (USED BY SHARD & SINGLE) =====================
async function scanAssignedSkus({
  skuList,
  itemsMap,
  eanDict,
  sitemapSet,
  knownSeriesSet,
  isInitialBaseline,
  alertMgr,
  onPeriodicCheckpoint
}) {
  const queue = [...skuList];
  const updatedItemsMap = new Map();

  let currentStaggerSec = BASE_STAGGER_SEC;
  let nextLaunchSlot = Date.now();
  let cooldownPromise = null;
  let consecutiveCooldowns = 0;
  let consecutive403 = 0;
  let cleanStreak = 0;
  let scannedCount = 0;
  let total429s = 0;
  let abortedBy403 = false;
  let stoppedByDeadline = false;
  let signalStopRequested = false;

  const onStopSignal = (sig) => {
    if (signalStopRequested) return;
    signalStopRequested = true;
    console.log(`[SIGNAL] Received ${sig} — saving shard checkpoint before exit...`);
    if (onPeriodicCheckpoint) {
      try {
        onPeriodicCheckpoint(`signal_${sig}`, updatedItemsMap, { scannedCount, total429s, abortedBy403, stoppedByDeadline });
      } catch (_) {}
    }
    process.exit(0);
  };
  process.on("SIGINT", () => onStopSignal("SIGINT"));
  process.on("SIGTERM", () => onStopSignal("SIGTERM"));

  async function acquireSlot() {
    const now = Date.now();
    const waitMs = Math.max(0, nextLaunchSlot - now);
    const stepMs = Math.round(currentStaggerSec * 1000) + Math.floor(Math.random() * 25);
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
        console.error("[FUNKO] Repeated HTTP 403 — stopping shard cleanly.");
        return;
      }
    } else {
      total429s++;
      currentStaggerSec = Math.min(2.4, +(currentStaggerSec * 1.12 + 0.08).toFixed(2));
    }

    const parsedRetry = parseInt(retryAfterStr, 10);
    const waitSec =
      status === 403
        ? Math.min(30, 5 * consecutive403)
        : !Number.isNaN(parsedRetry) && parsedRetry > 0
        ? Math.min(90, Math.max(12, parsedRetry))
        : consecutiveCooldowns === 1
        ? 18
        : consecutiveCooldowns === 2
        ? 35
        : 60;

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
  const skuRetries = new Map();

  async function worker() {
    while (!abortedBy403 && !stoppedByDeadline && !signalStopRequested) {
      if (Date.now() >= DEADLINE_MS) {
        stoppedByDeadline = true;
        break;
      }
      if (cooldownPromise) await cooldownPromise;
      if (abortedBy403 || stoppedByDeadline || signalStopRequested) break;

      const sku = queue.shift();
      if (sku === undefined) break;

      await acquireSlot();
      if (cooldownPromise) await cooldownPromise;
      if (abortedBy403 || stoppedByDeadline || signalStopRequested) {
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
        if (currentStaggerSec > BASE_STAGGER_SEC && cleanStreak >= 80) {
          currentStaggerSec = Math.max(BASE_STAGGER_SEC, +(currentStaggerSec * 0.94).toFixed(2));
          cleanStreak = 0;
        }

        const body = await r.text();
        let data = null;
        try {
          data = JSON.parse(body);
        } catch (_) {}

        const prevRec = itemsMap.get(sku);
        // A tracked card must never be wiped by a temporary Funko error
        if (!data?.product && prevRec && isDb404Kind(prevRec.kind)) {
          if (!isInvalidProductAnswer(data)) {
            const tries = (skuRetries.get(sku) || 0) + 1;
            skuRetries.set(sku, tries);
            if (tries <= 3) {
              queue.unshift(sku);
              await sleep(2000 * tries);
            } else {
              console.warn(`[WARN] SKU ${sku}: HTTP ${r.status} without product data — previous card kept`);
            }
            continue;
          }
          const missingRuns = (prevRec.missingRuns || 0) + 1;
          if (missingRuns < 3) {
            const kept = { ...prevRec, missingRuns, checkedAt: new Date().toISOString() };
            itemsMap.set(sku, kept);
            updatedItemsMap.set(sku, kept);
            scannedCount++;
            continue;
          }
        }
        const { rec, diffs, isNew404, newlyAddedImages } = parseSkuResponse(
          sku,
          r.status,
          data,
          sitemapSet.has(sku),
          prevRec,
          eanDict
        );
        itemsMap.set(sku, rec);
        updatedItemsMap.set(sku, rec);
        scannedCount++;

        if (!isInitialBaseline && isDb404Kind(rec.kind)) {
          if (rec.wentLiveFrom404) {
            const notes = diffs.length ? diffs.map((d) => d.summary) : ["Фигурка вышла в открытый доступ на funko.com"];
            alertMgr.registerAlert(sku, "went_live", rec, notes, diffs, newlyAddedImages, false);
          } else if (isNew404) {
            // Rule 1b: ANY newly appeared 404 figure (new series OR existing series) is sent IMMEDIATELY!
            const serKey = normalizeSeriesKey(rec.series);
            const isBrandNewSeries = Boolean(serKey && !knownSeriesSet.has(serKey));
            if (serKey) knownSeriesSet.add(serKey);

            const newChanges = [];
            if (isBrandNewSeries) {
              newChanges.push({
                field: "Новая серия",
                before: "не встречалась в базе",
                after: rec.series,
                summary: `Появилась совершенно новая серия: «${rec.series}»`
              });
            } else {
              newChanges.push({
                field: "Новая карточка",
                before: "пустой номер",
                after: rec.series ? `добавлена в серию «${rec.series}»` : `SKU ${sku}`,
                summary: rec.series ? `Появилась новая фигурка в серии «${rec.series}»` : `Появилась новая скрытая 404-карточка SKU ${sku}`
              });
            }
            if (rec.name) {
              newChanges.push({ field: "Имя", before: "не было", after: rec.name, summary: `Имя: «${rec.name}»` });
            } else if (rec.eanName) {
              newChanges.push({
                field: "Имя (EAN)",
                before: "скрыто на Funko",
                after: rec.eanName,
                summary: `Имя в базах EAN: «${rec.eanName}»`
              });
            }
            if (rec.boxNumber) {
              newChanges.push({
                field: "Коробка",
                before: "не было",
                after: `#${rec.boxNumber}`,
                summary: `Номер коробки: #${rec.boxNumber}`
              });
            }
            if (rec.isLimited || rec.loyaltyExclusivePieceCount) {
              const trueTier = !isRegularStoreOrExclusiveFlag(rec.loyaltyExclusiveFlag)
                ? rec.loyaltyExclusiveFlag
                : !isRegularStoreOrExclusiveFlag(rec.flag)
                ? rec.flag
                : "";
              const limText = rec.loyaltyExclusivePieceCount
                ? `${(trueTier || "LIMITED").toUpperCase()} (${rec.loyaltyExclusivePieceCount.toLocaleString("ru-RU")} шт.)`
                : (trueTier || "LIMITED").toUpperCase();
              newChanges.push({
                field: "Лимитка",
                before: "обычный выпуск",
                after: limText,
                summary: `Лимитированный выпуск: ${limText}`
              });
            }
            if (rec.hasPhotos) {
              newChanges.push({
                field: "Фото Funko",
                before: "не было",
                after: `${rec.photoCount} шт.`,
                summary: `Сразу загружены фото: ${rec.photoCount} шт.`
              });
            }

            const evType = rec.hasPhotos
              ? "new_photo_leak"
              : rec.isLimited
              ? "limited_update"
              : isBrandNewSeries
              ? "new_series_figure"
              : rec.kind === "404_extra_data"
              ? "new_extra_data"
              : "new_figure_in_series";

            alertMgr.registerAlert(
              sku,
              evType,
              rec,
              newChanges.map((c) => c.summary),
              newChanges,
              newlyAddedImages,
              isBrandNewSeries
            );
          } else if (diffs.length > 0) {
            // Rule 1a: If ONLY boxNumber changed, hold for end-of-run summary instead of sending an individual post!
            if (diffs.length === 1 && diffs[0].field === "Коробка") {
              alertMgr.recordBoxOnlyChange(sku, rec, diffs[0]);
            } else {
              const gotPhotos = diffs.some((d) => d.field === "Фото Funko");
              const gotLimited = rec.isLimited && diffs.some((d) => d.field === "Тираж" || d.field === "Лимитка");
              const type = gotPhotos ? "got_photos" : gotLimited ? "limited_update" : "field_update";
              alertMgr.registerAlert(
                sku,
                type,
                rec,
                diffs.map((d) => d.summary),
                diffs,
                newlyAddedImages,
                false
              );
            }
          }
        }

        const now = Date.now();
        if (now - lastLogAt >= 20000) {
          lastLogAt = now;
          const elapsedMin = Math.max(0.1, (now - RUN_STARTED_AT) / 60000);
          const rate = Math.round(scannedCount / elapsedMin);
          console.log(
            `[PROGRESS] Scanned ${scannedCount} (left ${queue.length}) | ${rate} SKU/min | step=${currentStaggerSec.toFixed(2)}s | 429s=${total429s} | alerts=${alertMgr.alertsMap.size} | boxOnly=${alertMgr.boxOnlyUpdates.length}`
          );
        }
        if (!DRY_RUN && onPeriodicCheckpoint && now - lastCheckpointAt >= 2 * 60 * 1000) {
          lastCheckpointAt = now;
          onPeriodicCheckpoint("periodic_2m", updatedItemsMap, { scannedCount, total429s, abortedBy403, stoppedByDeadline });
        }
      } catch (e) {
        const tries = (skuRetries.get(sku) || 0) + 1;
        if (tries <= 3) {
          skuRetries.set(sku, tries);
          queue.unshift(sku);
          await sleep(2000 * tries);
        } else {
          console.warn(`[WARN] SKU ${sku} failed after 3 retries: ${e?.message || e}`);
        }
      }
    }
  }

  const workers = [];
  for (let w = 0; w < WORKER_COUNT; w++) workers.push(worker());
  await Promise.all(workers);

  return { updatedItemsMap, scannedCount, total429s, abortedBy403, stoppedByDeadline };
}

// ===================== FUNKO EUROPE (SEPARATE rec.eu BLOCK — NEVER TOUCHES US FIELDS) =====================
const EU_PLACEHOLDER_TIMES = new Set(["12:00 AM", "01:00 AM", "08:00 AM"]);

/** "26/12" + "05:00 PM" + "GMT" -> { raw, at (ISO), text (KZT) }. Funko's 31/12 & 01/01 stubs return null. */
export function parseEuDrop(dropsAtObj, nowMs = Date.now()) {
  const dm = /^(\d{1,2})\/(\d{1,2})$/.exec(normCleanText(dropsAtObj?.formattedDropDate));
  const tm = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(normCleanText(dropsAtObj?.formattedDropTime));
  if (!dm || !tm) return null;
  const day = Number(dm[1]);
  const month = Number(dm[2]);
  const timeStr = `${tm[1].padStart(2, "0")}:${tm[2]} ${tm[3].toUpperCase()}`;
  const isStubDate = (day === 31 && month === 12) || (day === 1 && month === 1);
  if (isStubDate && EU_PLACEHOLDER_TIMES.has(timeStr)) return null;

  const tz = normCleanText(dropsAtObj.timeZone).toUpperCase();
  const hour = (Number(tm[1]) % 12) + (tm[3].toUpperCase() === "PM" ? 12 : 0) - (tz === "BST" ? 1 : 0);
  // Funko sends no year — take the one closest to today
  const baseYear = new Date(nowMs).getUTCFullYear();
  let best = NaN;
  for (const y of [baseYear - 1, baseYear, baseYear + 1]) {
    const t = Date.UTC(y, month - 1, day, hour, Number(tm[2]));
    if (Number.isNaN(best) || Math.abs(t - nowMs) < Math.abs(best - nowMs)) best = t;
  }
  return {
    raw: `${dm[0]} ${timeStr} ${tz}`.trim(),
    at: new Date(best).toISOString(),
    text: formatKztTime(new Date(best))
  };
}

export function buildEuBlock(p, prevEu = null, nowMs = Date.now()) {
  const priceValue = p.price?.sales?.value ?? null;
  const drop = parseEuDrop(p.dropsAtObj, nowMs);
  return {
    price: priceValue ? normCleanText(p.price?.sales?.formatted) : "",
    flag: p.flag && p.flag !== "null" ? normCleanText(p.flag) : "",
    online: Boolean(p.online),
    buyable: Boolean(p.online && p.available),
    preorder: p.availability_status === "preorder",
    released: Boolean(prevEu?.released || (p.online && p.available)), // has been on sale at least once
    dropRaw: drop?.raw || "",
    dropAt: drop?.at || "",
    dropText: drop?.text || "",
    url: p.pdpLink || "",
    checkedAt: new Date(nowMs).toISOString()
  };
}

export function detectEuUpdates(prevEu, next, nowMs = Date.now()) {
  const prev = prevEu || {};
  const diffs = [];
  if (prev.released) return diffs; // only upcoming figures matter: no restock or sale alerts
  const add = (field, before, after, summary) => diffs.push({ field, before, after, summary });

  if (next.buyable && !prev.buyable) {
    const how = next.preorder ? "можно оформить предзаказ" : "можно купить";
    add("Наличие EU", prev.online ? "нет в наличии" : "не продавалась", how, `Европа: ${how}`);
  }
  if (next.online && !prev.online) {
    add("Страница EU", "закрыта (404)", "открыта", "Страница открылась на европейском сайте Funko");
  }
  if (next.dropRaw && next.dropRaw !== (prev.dropRaw || "") && Date.parse(next.dropAt) > nowMs - 2 * 3600 * 1000) {
    add("Старт продаж EU", prev.dropText || "не был назначен", next.dropText, `Старт продаж в Европе: ${next.dropText}`);
  }
  if (next.flag && next.flag !== (prev.flag || "")) {
    add("Метка EU", prev.flag || "не было", next.flag, `Метка в Европе: ${next.flag}`);
  }
  if (next.price && next.price !== (prev.price || "")) {
    add("Цена EU", prev.price || "не было", next.price, `Цена в Европе: ${prev.price ? prev.price + " -> " : ""}${next.price}`);
  }
  return diffs;
}

export function pickEuEventType(diffs) {
  const has = (f) => diffs.some((d) => d.field === f);
  if (has("Наличие EU")) return "eu_buyable";
  if (has("Страница EU")) return "eu_live";
  if (has("Старт продаж EU")) return "eu_drop";
  return "eu_update";
}

/** SKUs worth checking in Europe: a name, a flag, photos, a limited edition, or already seen with EU data. */
function isEuHotRecord(r) {
  if (!isDb404Kind(r.kind)) return false;
  if (r.kind === "went_live") return !r.eu?.released; // out in the US, but may still be upcoming in Europe
  return Boolean(
    normCleanText(r.name) ||
      normCleanText(r.eanName) ||
      normCleanText(r.flag) ||
      r.hasPhotos ||
      r.isLimited ||
      r.eu?.price ||
      r.eu?.flag ||
      r.eu?.online
  );
}

async function scanEuSkus({ skuList, itemsMap, euBaselineReady, alertMgr, onPeriodicCheckpoint }) {
  const euUpdates = new Map();
  const stats = { scannedCount: 0, total429s: 0, abortedBy403: false, stoppedByDeadline: false };
  let staggerMs = BASE_STAGGER_SEC * 1000;
  let blocksInRow = 0;
  let lastCheckpointAt = Date.now();
  let lastLogAt = Date.now();

  const onStopSignal = (sig) => {
    console.log(`[SIGNAL] Received ${sig} — saving EU checkpoint before exit...`);
    try {
      onPeriodicCheckpoint(`signal_${sig}`, euUpdates, stats);
    } catch (_) {}
    process.exit(0);
  };
  process.on("SIGINT", () => onStopSignal("SIGINT"));
  process.on("SIGTERM", () => onStopSignal("SIGTERM"));

  const queue = skuList.map((sku) => ({ sku, tries: 0 }));
  while (queue.length > 0) {
    if (Date.now() >= DEADLINE_MS) {
      stats.stoppedByDeadline = true;
      break;
    }
    const job = queue.shift();
    const startedAt = Date.now();
    const retryLater = async (why) => {
      job.tries++;
      if (job.tries <= 3) {
        queue.unshift(job);
        await sleep(2000 * job.tries);
      } else {
        console.warn(`[EU] SKU ${job.sku} skipped after 3 retries (${why}) — previous EU data kept`);
      }
    };

    try {
      const r = await fetchWithTimeout(
        `${FUNKO_ORIGIN}/on/demandware.store/${EU_SITE_PATH}/Product-Variation?pid=${job.sku}`,
        { headers: { Accept: "application/json", "Accept-Language": "en-GB,en;q=0.9" } },
        15000
      );

      if (r.status === 429 || r.status === 403) {
        blocksInRow++;
        if (r.status === 429) {
          stats.total429s++;
          staggerMs = Math.min(3000, staggerMs * 1.15);
        }
        if (blocksInRow >= 8) {
          stats.abortedBy403 = true;
          console.error(`[EU] Repeated HTTP ${r.status} — stopping EU shard cleanly.`);
          break;
        }
        queue.unshift(job);
        const retryAfter = parseInt(r.headers.get("retry-after") || "", 10);
        const waitSec = retryAfter > 0 ? Math.min(90, Math.max(12, retryAfter)) : Math.min(60, 18 * blocksInRow);
        console.log(`[EU BACKOFF] HTTP ${r.status} -> waiting ${waitSec}s`);
        await sleep(waitSec * 1000);
        continue;
      }
      blocksInRow = 0;

      let data = null;
      try {
        data = JSON.parse(await r.text());
      } catch (_) {}

      if (!data?.product) {
        if (isInvalidProductAnswer(data)) stats.scannedCount++;
        else await retryLater(`HTTP ${r.status}`);
      } else {
        const p = data.product;
        const rec = itemsMap.get(job.sku);
        const eu = buildEuBlock(p, rec?.eu);
        euUpdates.set(job.sku, eu);
        stats.scannedCount++;

        // First ever EU pass only fills the base silently; later every change is an alert
        if (rec && (rec.eu || euBaselineReady)) {
          const diffs = detectEuUpdates(rec.eu, eu);
          if (diffs.length > 0) {
            const euPhotos = rec.hasPhotos
              ? []
              : (p.images?.["hi-res"] || [])
                  .map((img) => normalizeImgUrl(img.url))
                  .filter((u) => u && !u.includes("missing-product-image"));
            const cardRec = {
              ...rec,
              eu,
              name: cleanFunkoOfficialName(p.productName) || rec.name || "",
              ...(euPhotos.length > 0 ? { hasPhotos: true, images: euPhotos, photoCount: euPhotos.length } : {})
            };
            alertMgr.registerAlert(job.sku, pickEuEventType(diffs), cardRec, diffs.map((d) => d.summary), diffs, [], false);
          }
        }
      }
    } catch (e) {
      await retryLater(e?.message || String(e));
    }

    const now = Date.now();
    if (now - lastLogAt >= 20000) {
      lastLogAt = now;
      console.log(`[EU PROGRESS] ${stats.scannedCount} done, ${queue.length} left | 429s=${stats.total429s} | alerts=${alertMgr.alertsMap.size}`);
    }
    if (now - lastCheckpointAt >= 2 * 60 * 1000) {
      lastCheckpointAt = now;
      onPeriodicCheckpoint("periodic_2m", euUpdates, stats);
    }
    const waitMs = staggerMs - (Date.now() - startedAt);
    if (waitMs > 0 && queue.length > 0) await sleep(waitMs);
  }

  return { euUpdates, ...stats };
}

async function runEuShard(base, shardSpec) {
  console.log(`[EU SHARD ${SHARD_ID}] Starting: ${shardSpec.label} | baselineReady=${Boolean(base.euBaselineReady)}`);
  await refreshRecipients(true);

  const itemsMap = new Map();
  for (const it of base.items || []) itemsMap.set(Number(it.sku), it);
  const alertMgr = createLiveAlertManager(!base.hasPriorBaseline);

  const saveEuArtifact = (reason, euUpdates, stats) => {
    if (DRY_RUN) return;
    writeGzipJson(SHARD_OUT_FILE, {
      shardId: SHARD_ID,
      role: shardSpec.role,
      label: shardSpec.label,
      reason,
      finishedAt: new Date().toISOString(),
      scannedCount: 0,
      euScannedCount: stats.scannedCount,
      assignedCount: shardSpec.skus.length,
      total429s: stats.total429s,
      abortedBy403: stats.abortedBy403,
      stoppedByDeadline: stats.stoppedByDeadline,
      updatedItems: [],
      euUpdates: Array.from(euUpdates, ([sku, eu]) => ({ sku, eu })),
      historyEvents: alertMgr.historyEvents,
      boxOnlyUpdates: [],
      overflowAlerts: alertMgr.overflowAlerts,
      alertsCount: alertMgr.alertsMap.size
    });
  };

  const res = await scanEuSkus({
    skuList: shardSpec.skus,
    itemsMap,
    euBaselineReady: Boolean(base.euBaselineReady),
    alertMgr,
    onPeriodicCheckpoint: saveEuArtifact
  });
  await alertMgr.drain();
  saveEuArtifact("completed", res.euUpdates, res);
  console.log(`[EU SHARD ${SHARD_ID}] Finished: ${res.scannedCount}/${shardSpec.skus.length}, alerts=${alertMgr.alertsMap.size}, 429s=${res.total429s}`);
}

// ===================== PROMOTIONS (US + EUROPE) =====================
function startPromoCheck(itemsMap) {
  let prev = null;
  try {
    if (fs.existsSync(PROMO_FILE)) prev = JSON.parse(fs.readFileSync(PROMO_FILE, "utf8"));
  } catch (e) {
    console.warn("[PROMO] Could not read promo-state.json:", e.message);
  }
  const nowMs = Date.now();
  const upcomingDrops = Array.from(itemsMap.values())
    .filter((r) => isDb404Kind(r.kind) && r.eu?.dropAt && !r.eu.released && Date.parse(r.eu.dropAt) > nowMs && Date.parse(r.eu.dropAt) < nowMs + 60 * 24 * 3600 * 1000)
    .map((r) => ({ sku: r.sku, at: r.eu.dropAt, price: r.eu.price, title: r.eanName || r.name || r.series }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.sku - b.sku);

  return checkPromotions({
    prev,
    upcomingDrops,
    fetchPage: async (url, redirect) => {
      const r = await fetchWithTimeout(url, { redirect, headers: { Accept: "text/html,application/xml", "Accept-Language": "en-GB,en;q=0.9" } }, 25000);
      return { status: r.status, body: redirect === "manual" ? "" : await r.text() };
    }
  });
}

// ===================== MODE 1: PREPARE + 12 EAN DBs =====================
async function runPrepareMode() {
  const { itemsMap, eanDict, hasPriorBaseline } = loadState();
  const isInitialBaseline = !hasPriorBaseline;
  const hadPriorDsData = Array.from(eanDict.values()).some((v) => Boolean(v?.dsTitle));
  const hadPriorDkData = Array.from(eanDict.values()).some((v) => Boolean(v?.dkTitle));
  const hadPriorRxData = Array.from(eanDict.values()).some((v) => Boolean(v?.rxTitle));
  const hadPriorCsData = Array.from(eanDict.values()).some((v) => Boolean(v?.csTitle));
  const hadPriorPbData = Array.from(eanDict.values()).some((v) => Boolean(v?.pbTitle));
  const hadPriorMcData = Array.from(eanDict.values()).some((v) => Boolean(v?.mcTitle));
  const hadPriorInData = Array.from(eanDict.values()).some((v) => Boolean(v?.inTitle || v?.inEta));
  await refreshRecipients(true);

  const knownSeriesSet = new Set();
  for (const r of itemsMap.values()) {
    if (isDb404Kind(r.kind) && r.series) knownSeriesSet.add(normalizeSeriesKey(r.series));
  }

  console.log(
    `[PREPARE] Starting silent scan ${RANGE_START}-${RANGE_END} | shards=${TOTAL_RANGE_SHARDS}+1 | db=${itemsMap.size} SKUs | ${formatKztTime()}`
  );

  const alertMgr = createLiveAlertManager(isInitialBaseline);
  const eanStats = { pf: 0, heo: 0, ds: 0, rx: 0, cs: 0, pb: 0, mc: 0, inn: 0, dk: 0, ew: 0, kd: 0, ibs: 0 };
  const promoCheck = startPromoCheck(itemsMap); // runs alongside the EAN databases

  if (!SKIP_EAN) {
    console.log(`[PREPARE] Polling 12 EAN databases (Palletfly, Heo, DSModellismo [full=${!hadPriorDsData}], Reflexshop [full=${!hadPriorRxData}], Coolshop, Pokebreak [full=${!hadPriorPbData}], MysteryCollective [single-only], Innelec [full=${!hadPriorInData}], KnihyDobrovsky, IBS) + Dobré-Knihy sync file...`);
    const [pf, heo, ds, rx, cs, pb, mc, inn, kd, ibs] = await Promise.all([
      fetchPalletfly(eanDict, isInitialBaseline),
      fetchHeo(eanDict, isInitialBaseline),
      fetchDsModellismo(eanDict, isInitialBaseline || !hadPriorDsData),
      fetchReflexshop(eanDict, isInitialBaseline || !hadPriorRxData),
      fetchCoolshop(eanDict),
      fetchPokebreak(eanDict, isInitialBaseline || !hadPriorPbData),
      fetchMysteryCollective(eanDict),
      fetchInnelec(eanDict, isInitialBaseline || !hadPriorInData),
      fetchKnihyDobrovsky(eanDict),
      fetchIbsAlgolia(eanDict)
    ]);
    const dk = loadDobreKnihyImport(eanDict);
    eanStats.pf = pf;
    eanStats.heo = heo;
    eanStats.ds = ds;
    eanStats.rx = rx;
    eanStats.cs = cs;
    eanStats.pb = pb;
    eanStats.mc = mc;
    eanStats.inn = inn;
    eanStats.dk = dk;
    eanStats.kd = kd;
    eanStats.ibs = ibs;
    console.log(`[PREPARE] Bulk EAN done: PF=${pf}, Heo=${heo}, DS=${ds}, RX=${rx}, CS=${cs}, PB=${pb}, MC=${mc}, IN=${inn}, DK=${dk}, KD=${kd}, IBS=${ibs}, Dict=${eanDict.size}`);

    const firstTimeBackfillReveals = [];
    let firstTimeBackfillEtaCount = 0;
    const backfillLabels = new Set();

    for (const r of itemsMap.values()) {
      if (!isDb404Kind(r.kind) || r.kind === "went_live") continue;
      const upc = r.upc || calcUPC(r.sku);
      const entry = upc ? eanDict.get(upc) : null;
      if (!entry) continue;
      const hadNameBefore = Boolean(normCleanText(r.name) || normCleanText(r.eanName));
      const res = applyEanEntryToRecord(r, entry);
      if (res.changed && !isInitialBaseline) {
        const isFirstDs = !hadPriorDsData && Boolean(entry.dsTitle || entry.dsImageUrl || entry.dsEta);
        const isFirstDk = !hadPriorDkData && Boolean(entry.dkTitle || entry.dkImageUrl || entry.dkEta);
        const isFirstRx = !hadPriorRxData && Boolean(entry.rxTitle);
        const isFirstCs = !hadPriorCsData && Boolean(entry.csTitle);
        const isFirstPb = !hadPriorPbData && Boolean(entry.pbTitle || entry.pbImageUrl);
        const isFirstMc = !hadPriorMcData && Boolean(entry.mcTitle || entry.mcImageUrl || entry.mcEta);
        const isFirstIn = !hadPriorInData && Boolean(entry.inTitle || entry.inImageUrl || entry.inEta);
        if (isFirstDs || isFirstDk || isFirstRx || isFirstCs || isFirstPb || isFirstMc || isFirstIn) {
          if (isFirstDs) backfillLabels.add("DSModellismo.it");
          if (isFirstDk) backfillLabels.add("Dobré-Knihy.cz");
          if (isFirstRx) backfillLabels.add("Reflexshop.hu");
          if (isFirstCs) backfillLabels.add("Coolshop");
          if (isFirstPb) backfillLabels.add("Pokebreak.eu");
          if (isFirstMc) backfillLabels.add("MysteryCollective.com");
          if (isFirstIn) backfillLabels.add("Innelec.com");
          const histEntry = buildHistoryEntry(r.sku, "ean_unlocked", r, res.notes, res.changes, res.newImages, false);
          alertMgr.historyEvents.push(histEntry);
          if (!hadNameBefore || res.changes.some((c) => c.field === "Имя (EAN)")) {
            firstTimeBackfillReveals.push({ sku: r.sku, series: r.series || "", name: r.eanName || "", src: (r.eanSources || []).join(", ") });
          } else {
            firstTimeBackfillEtaCount++;
          }
        } else {
          alertMgr.registerAlert(r.sku, "ean_unlocked", r, res.notes, res.changes, res.newImages, false);
        }
      }
    }

    if ((firstTimeBackfillReveals.length > 0 || firstTimeBackfillEtaCount > 0) && TG_BOT_TOKEN && activeRecipients.size > 0) {
      firstTimeBackfillReveals.sort((a, b) => b.sku - a.sku);
      const srcStr = Array.from(backfillLabels).join(" + ");
      const sampleLines = firstTimeBackfillReveals
        .slice(0, 22)
        .map((x) => `• <code>${x.sku}</code> <b>${escHtml(x.name)}</b>${x.series ? ` <i>(${escHtml(x.series)})</i>` : ""}`);
      await sendTelegramText(
        [
          `<b>ПЕРВИЧНЫЙ ИМПОРТ НОВЫХ БАЗ (${escHtml(srcStr)})</b>`,
          `Новых и уточнённых имён: <b>${firstTimeBackfillReveals.length}</b>${firstTimeBackfillEtaCount > 0 ? ` · Дополнено дат релиза (ETA) и фото: <b>${firstTimeBackfillEtaCount}</b>` : ""}`,
          "<i>Чтобы не заваливать чат сотнями отдельных постов, первичный импорт собран в одно сообщение. Все карточки уже записаны в базу, подключены в 11-й поток ожидания фото и будут доступны в HTML-сводке /day сразу после завершения прохода.</i>",
          "",
          ...sampleLines,
          firstTimeBackfillReveals.length > 22 ? `<i>... и ещё ${firstTimeBackfillReveals.length - 22} шт. (полная витрина — в /day)</i>` : "",
          "",
          "<i>Со следующего прогона каждое новое появление будет приходить отдельным постом сразу.</i>"
        ]
          .filter(Boolean)
          .join("\n"),
        true
      );
    }
  }

  const sitemapSet = await fetchSitemapLiveSet();
  const plan = buildDisjoint11WorkerPlan(itemsMap, sitemapSet, RANGE_START, RANGE_END, TOTAL_RANGE_SHARDS, EU_SHARDS);

  for (const sh of Object.values(plan.shards)) {
    console.log(`[PLAN] ${sh.label}`);
  }

  // "Silent first pass": alerts start only when almost all hot SKUs already have an EU snapshot
  const euHot = Array.from(itemsMap.values()).filter((r) => r.sku >= RANGE_START && r.sku <= RANGE_END && isEuHotRecord(r));
  const euBaselineReady = euHot.length > 0 && euHot.filter((r) => r.eu).length / euHot.length >= 0.9;

  const promo = await promoCheck;
  if (TG_BOT_TOKEN && activeRecipients.size > 0) {
    try {
      for (const msg of promo.messages) await sendTelegramText(msg, true);
      for (const msg of promo.adminMessages) await sendTelegramText(msg, true, { adminOnly: true });
    } catch (e) {
      console.error("[PROMO] Telegram send failed:", e?.message || e);
    }
  }

  await alertMgr.drain();

  const dictObj = {};
  for (const [k, v] of eanDict.entries()) dictObj[k] = v;

  fs.mkdirSync(BUNDLE_DIR, { recursive: true });
  writeGzipJson(path.join(BUNDLE_DIR, "base-state.json.gz"), {
    startedAtIso: new Date(RUN_STARTED_AT).toISOString(),
    hasPriorBaseline,
    euBaselineReady,
    promoState: promo.state,
    items: Array.from(itemsMap.values()).map(compactItemForSave),
    eanDict: dictObj,
    sitemapSkus: Array.from(sitemapSet),
    knownSeries: Array.from(knownSeriesSet),
    eanStats,
    prepareHistoryEvents: alertMgr.historyEvents,
    prepareAlertsCount: alertMgr.alertsMap.size,
    prepareOverflow: alertMgr.overflowAlerts
  });
  fs.writeFileSync(path.join(BUNDLE_DIR, "plan.json"), JSON.stringify(plan, null, 2));
  console.log(`[PREPARE] Bundle saved to ${BUNDLE_DIR} (total disjoint SKUs=${plan.totalAssignedSkus})`);
}

// ===================== MODE 2: SHARD (1..11) =====================
async function runShardMode() {
  if (!SHARD_ID || SHARD_ID < 1) {
    throw new Error(`Invalid SHARD_ID=${SHARD_ID} in shard mode`);
  }
  const basePath = path.join(BUNDLE_DIR, "base-state.json.gz");
  const planPath = path.join(BUNDLE_DIR, "plan.json");
  if (!fs.existsSync(basePath) || !fs.existsSync(planPath)) {
    throw new Error(`Missing prepared bundle in ${BUNDLE_DIR}`);
  }

  const base = readGzipJson(basePath);
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  const shardSpec = plan.shards[String(SHARD_ID)];
  if (!shardSpec) {
    throw new Error(`Shard ${SHARD_ID} not found in plan.json`);
  }

  if (shardSpec.role === "eu_watch") {
    await runEuShard(base, shardSpec);
    return;
  }

  console.log(`[SHARD ${SHARD_ID}] Starting: ${shardSpec.label}`);
  await refreshRecipients(true);

  const itemsMap = new Map();
  for (const it of base.items || []) itemsMap.set(Number(it.sku), it);
  const eanDict = new Map(Object.entries(base.eanDict || {}));
  const sitemapSet = new Set(base.sitemapSkus || []);
  const knownSeriesSet = new Set(base.knownSeries || []);
  const isInitialBaseline = !base.hasPriorBaseline;

  const alertMgr = createLiveAlertManager(isInitialBaseline);
  let ewMatched = 0;
  let ewPatch = {};

  const saveShardArtifact = (reason, updatedItemsMap, stats) => {
    if (DRY_RUN) return;
    writeGzipJson(SHARD_OUT_FILE, {
      shardId: SHARD_ID,
      role: shardSpec.role,
      label: shardSpec.label,
      reason,
      finishedAt: new Date().toISOString(),
      scannedCount: stats.scannedCount,
      assignedCount: shardSpec.skus.length,
      total429s: stats.total429s,
      abortedBy403: stats.abortedBy403,
      stoppedByDeadline: stats.stoppedByDeadline,
      ewMatched,
      eanDictPatch: ewPatch,
      updatedItems: Array.from(updatedItemsMap.values()).map(compactItemForSave),
      historyEvents: alertMgr.historyEvents,
      boxOnlyUpdates: alertMgr.boxOnlyUpdates,
      overflowAlerts: alertMgr.overflowAlerts,
      alertsCount: alertMgr.alertsMap.size
    });
  };

  const scanRes = await scanAssignedSkus({
    skuList: shardSpec.skus,
    itemsMap,
    eanDict,
    sitemapSet,
    knownSeriesSet,
    isInitialBaseline,
    alertMgr,
    onPeriodicCheckpoint: saveShardArtifact
  });

  // Elbenwald prefix check strictly scoped to THIS shard's own assigned SKUs (zero cross-shard overlap!)
  if (!SKIP_EAN && Date.now() < DEADLINE_MS && shardSpec.skus.length > 0) {
    const mySkusSet = new Set(shardSpec.skus);
    const ewRes = await fetchElbenwaldPrefixes(eanDict, itemsMap, mySkusSet);
    ewMatched = ewRes.matched;
    ewPatch = ewRes.patchObj;
    if (ewMatched > 0) {
      for (const sku of mySkusSet) {
        const r = itemsMap.get(sku);
        if (!r || !isDb404Kind(r.kind) || r.kind === "went_live") continue;
        const upc = r.upc || calcUPC(sku);
        const entry = upc ? eanDict.get(upc) : null;
        if (!entry) continue;
        const res = applyEanEntryToRecord(r, entry);
        if (res.changed) {
          scanRes.updatedItemsMap.set(sku, r);
          if (!isInitialBaseline) {
            alertMgr.registerAlert(sku, "ean_unlocked", r, res.notes, res.changes, res.newImages, false);
          }
        }
      }
    }
  }

  await alertMgr.drain();
  saveShardArtifact("completed", scanRes.updatedItemsMap, scanRes);
  console.log(
    `[SHARD ${SHARD_ID}] Finished: scanned=${scanRes.scannedCount}/${shardSpec.skus.length}, alerts=${alertMgr.alertsMap.size}, boxOnly=${alertMgr.boxOnlyUpdates.length}, 429s=${scanRes.total429s}`
  );
}

// ===================== MODE 3: MERGE + FINAL REPORT =====================
async function runMergeMode() {
  const basePath = path.join(BUNDLE_DIR, "base-state.json.gz");
  if (!fs.existsSync(basePath)) {
    throw new Error(`Missing base-state.json.gz in ${BUNDLE_DIR}`);
  }

  const base = readGzipJson(basePath);
  const prevHistoryEvents = loadHistoryEvents();
  await refreshRecipients(true);

  const itemsMap = new Map();
  for (const it of base.items || []) itemsMap.set(Number(it.sku), it);
  const eanDict = new Map(Object.entries(base.eanDict || {}));

  const shardFiles = findFilesRecursive(SHARDS_DIR, (name) => /^shard-\d+\.json\.gz$/i.test(name)).sort();
  console.log(`[MERGE] Found ${shardFiles.length} shard result file(s)`);

  let totalScanned = 0;
  let total429s = 0;
  let any403 = false;
  let anyDeadline = false;
  let totalEw = 0;
  let totalAlerts = base.prepareAlertsCount || 0;
  const allNewHistory = [...(base.prepareHistoryEvents || [])];
  const allBoxOnly = [];
  const allOverflow = [...(base.prepareOverflow || [])];
  const completedShardIds = [];
  const euUpdates = [];
  let euScanned = 0;

  for (const file of shardFiles) {
    try {
      const sh = readGzipJson(file);
      completedShardIds.push(sh.shardId);
      totalScanned += sh.scannedCount || 0;
      total429s += sh.total429s || 0;
      if (sh.abortedBy403) any403 = true;
      if (sh.stoppedByDeadline) anyDeadline = true;
      totalEw += sh.ewMatched || 0;
      totalAlerts += sh.alertsCount || 0;

      if (sh.eanDictPatch && typeof sh.eanDictPatch === "object") {
        for (const [upc, patch] of Object.entries(sh.eanDictPatch)) {
          mergeEanDictEntry(eanDict, upc, patch);
        }
      }
      for (const item of sh.updatedItems || []) {
        const skuNum = Number(item.sku);
        const existing = itemsMap.get(skuNum);
        if (existing && Array.isArray(existing.changeLog) && existing.changeLog.length > 0 && isDb404Kind(item.kind)) {
          if (!Array.isArray(item.changeLog)) item.changeLog = [];
          for (const oldEv of existing.changeLog) {
            const cObjs = Array.isArray(oldEv.c) ? oldEv.c.map((x) => ({ field: x[0], before: x[1], after: x[2] })) : [];
            appendChangeLogEntry(item, { ts: oldEv.ts, type: oldEv.t, changes: cObjs, notes: oldEv.n || [] });
          }
        }
        if (existing?.firstSeenAt && isDb404Kind(item.kind)) {
          const exMs = Date.parse(existing.firstSeenAt);
          const itMs = Date.parse(item.firstSeenAt || "");
          if (!Number.isNaN(exMs) && (Number.isNaN(itMs) || exMs < itMs)) item.firstSeenAt = existing.firstSeenAt;
        }
        itemsMap.set(skuNum, item);
      }
      if (Array.isArray(sh.euUpdates)) euUpdates.push(...sh.euUpdates);
      euScanned += sh.euScannedCount || 0;
      if (Array.isArray(sh.historyEvents)) allNewHistory.push(...sh.historyEvents);
      if (Array.isArray(sh.boxOnlyUpdates)) allBoxOnly.push(...sh.boxOnlyUpdates);
      if (Array.isArray(sh.overflowAlerts)) allOverflow.push(...sh.overflowAlerts);
    } catch (e) {
      console.error(`[MERGE] Failed reading ${file}:`, e.message);
    }
  }

  // Applied after all US shards, so neither side can overwrite the other
  for (const { sku, eu } of euUpdates) {
    const item = itemsMap.get(Number(sku));
    if (item && isDb404Kind(item.kind)) item.eu = eu;
  }

  if (base.hasPriorBaseline) {
    for (const ev of allNewHistory) {
      const targetItem = itemsMap.get(Number(ev?.sku));
      if (targetItem && isDb404Kind(targetItem.kind)) {
        appendChangeLogEntry(targetItem, ev);
      }
    }
  }

  let db404 = 0, withPhotos = 0, withExtra = 0, plainOnly = 0, limitedCount = 0, eanDecodedCount = 0;
  for (const r of itemsMap.values()) {
    if (!isDb404Kind(r.kind)) continue;
    db404++;
    if (r.kind === "404_leak_photo") withPhotos++;
    else if (r.kind === "404_extra_data") withExtra++;
    else if (r.kind === "404_plain") plainOnly++;
    if (r.isLimited) limitedCount++;
    if (r.eanDecoded) eanDecodedCount++;
  }

  const startedMs = Date.parse(base.startedAtIso || "") || RUN_STARTED_AT;
  const durationMin = Math.max(1, Math.round((Date.now() - startedMs) / 60000));
  const eanStats = { ...(base.eanStats || {}), ew: totalEw };
  const isInitialBaseline = !base.hasPriorBaseline;

  const summaryObj = {
    finishedAt: new Date().toISOString(),
    finishedAtKzt: formatKztTime(),
    durationMin,
    parallelShardsCompleted: completedShardIds.length,
    isInitialBaseline,
    range: [RANGE_START, RANGE_END],
    scannedFunkoSkus: totalScanned,
    scannedEuSkus: euScanned,
    total429s,
    abortedBy403: any403,
    stoppedByDeadline: anyDeadline,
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
    alertsSentCount: totalAlerts,
    boxOnlyUpdatesCount: allBoxOnly.length
  };

  if (!DRY_RUN) {
    saveState(itemsMap, eanDict, summaryObj);
    saveHistoryEvents(prevHistoryEvents, isInitialBaseline ? [] : allNewHistory);
    if (base.promoState) fs.writeFileSync(PROMO_FILE, JSON.stringify(base.promoState, null, 1));
  }

  if (!TG_BOT_TOKEN || activeRecipients.size === 0) return;

  if (allOverflow.length > 0) {
    await sendTelegramText(formatOverflowDigest(allOverflow), true);
  }

  // Rule 1a: Send consolidated Box-Number-Only updates list right at the end!
  if (allBoxOnly.length > 0) {
    await sendTelegramText(formatBoxOnlySummary(allBoxOnly), true);
  }

  // Silent on normal completion — notify Telegram ONLY if shards failed / 403 / deadline / zero scanned!
  const expectedShards = TOTAL_RANGE_SHARDS + 1 + EU_SHARDS;
  const missingShards = [];
  const completedSet = new Set(completedShardIds.map(Number));
  for (let s = 1; s <= expectedShards; s++) {
    if (!completedSet.has(s)) missingShards.push(s);
  }
  const hasRunProblem = missingShards.length > 0 || any403 || anyDeadline || totalScanned === 0;
  if (hasRunProblem) {
    const issueLines = [
      `<b>СБОЙ ВО ВРЕМЯ ПРОВЕРКИ FUNKO (${RANGE_START}–${RANGE_END})</b>`,
      `Время: ${escHtml(formatKztTime())} (длительность: ${durationMin} мин)`
    ];
    if (missingShards.length > 0) {
      issueLines.push(`• Не завершились потоки (${completedShardIds.length}/${expectedShards}): <b>#${missingShards.join(", #")}</b>`);
    }
    if (totalScanned === 0) {
      issueLines.push("• Проверено <b>0 SKU</b> — данные не обновились.");
    }
    if (any403) {
      issueLines.push("• Часть запросов получила <b>HTTP 403</b> от Funko.");
    }
    if (anyDeadline) {
      issueLines.push("• Один из потоков упёрся в лимит времени (прогресс сохранён).");
    }
    if (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID) {
      const runUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
      issueLines.push(`Лог запуска: ${escHtml(runUrl)}`);
    }
    await sendTelegramText(issueLines.join("\n"), true, { adminOnly: true });
  }
  console.log(`[MERGE] Done in ${durationMin}m (silent=${!hasRunProblem}). TotalScanned=${totalScanned}, Alerts=${totalAlerts}, BoxOnly=${allBoxOnly.length}, Shards=${completedShardIds.length}/${expectedShards}`);
}

// ===================== MODE 4: SINGLE (LOCAL / STANDALONE FALLBACK) =====================
async function runSingleMode() {
  const { itemsMap, eanDict, hasPriorBaseline } = loadState();
  const prevHistoryEvents = loadHistoryEvents();
  const isInitialBaseline = !hasPriorBaseline;
  await refreshRecipients(true);

  const knownSeriesSet = new Set();
  for (const r of itemsMap.values()) {
    if (isDb404Kind(r.kind) && r.series) knownSeriesSet.add(normalizeSeriesKey(r.series));
  }

  console.log(`[SINGLE] Starting silent scan ${RANGE_START}-${RANGE_END} | db=${itemsMap.size} SKUs | ${formatKztTime()}`);

  const alertMgr = createLiveAlertManager(isInitialBaseline);
  const hadPriorDsData = Array.from(eanDict.values()).some((v) => Boolean(v?.dsTitle));
  const hadPriorRxData = Array.from(eanDict.values()).some((v) => Boolean(v?.rxTitle));
  const hadPriorPbData = Array.from(eanDict.values()).some((v) => Boolean(v?.pbTitle));
  const hadPriorInData = Array.from(eanDict.values()).some((v) => Boolean(v?.inTitle || v?.inEta));
  const eanStats = { pf: 0, heo: 0, ds: 0, rx: 0, cs: 0, pb: 0, mc: 0, inn: 0, dk: 0, ew: 0, kd: 0, ibs: 0 };

  if (!SKIP_EAN) {
    const [pf, heo, ds, rx, cs, pb, mc, inn, kd, ibs] = await Promise.all([
      fetchPalletfly(eanDict, isInitialBaseline),
      fetchHeo(eanDict, isInitialBaseline),
      fetchDsModellismo(eanDict, isInitialBaseline || !hadPriorDsData),
      fetchReflexshop(eanDict, isInitialBaseline || !hadPriorRxData),
      fetchCoolshop(eanDict),
      fetchPokebreak(eanDict, isInitialBaseline || !hadPriorPbData),
      fetchMysteryCollective(eanDict),
      fetchInnelec(eanDict, isInitialBaseline || !hadPriorInData),
      fetchKnihyDobrovsky(eanDict),
      fetchIbsAlgolia(eanDict)
    ]);
    const dk = loadDobreKnihyImport(eanDict);
    eanStats.pf = pf;
    eanStats.heo = heo;
    eanStats.ds = ds;
    eanStats.rx = rx;
    eanStats.cs = cs;
    eanStats.pb = pb;
    eanStats.mc = mc;
    eanStats.inn = inn;
    eanStats.dk = dk;
    eanStats.kd = kd;
    eanStats.ibs = ibs;
    for (const r of itemsMap.values()) {
      if (!isDb404Kind(r.kind) || r.kind === "went_live") continue;
      const upc = r.upc || calcUPC(r.sku);
      const entry = upc ? eanDict.get(upc) : null;
      if (!entry) continue;
      const res = applyEanEntryToRecord(r, entry);
      if (res.changed && !isInitialBaseline) {
        alertMgr.registerAlert(r.sku, "ean_unlocked", r, res.notes, res.changes, res.newImages, false);
      }
    }
  }

  const sitemapSet = await fetchSitemapLiveSet();
  const plan = buildDisjoint11WorkerPlan(itemsMap, sitemapSet, RANGE_START, RANGE_END, 1);
  const fullQueue = [...plan.shards["2"].skus.filter((s) => s >= RANGE_START && s <= RANGE_END), ...plan.shards["1"].skus];

  const scanRes = await scanAssignedSkus({
    skuList: fullQueue,
    itemsMap,
    eanDict,
    sitemapSet,
    knownSeriesSet,
    isInitialBaseline,
    alertMgr,
    onPeriodicCheckpoint: null
  });

  if (!SKIP_EAN && Date.now() < DEADLINE_MS) {
    const ewRes = await fetchElbenwaldPrefixes(eanDict, itemsMap, new Set(fullQueue));
    eanStats.ew = ewRes.matched;
  }

  await alertMgr.drain();

  let db404 = 0, withPhotos = 0, withExtra = 0, plainOnly = 0, limitedCount = 0, eanDecodedCount = 0;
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
    scannedFunkoSkus: scanRes.scannedCount,
    total429s: scanRes.total429s,
    abortedBy403: scanRes.abortedBy403,
    stoppedByDeadline: scanRes.stoppedByDeadline,
    eanStats,
    dbTotals: { db404, withPhotos, withExtra, plainOnly, limitedCount, eanDecodedCount, eanDictSize: eanDict.size },
    alertsSentCount: alertMgr.alertsMap.size,
    boxOnlyUpdatesCount: alertMgr.boxOnlyUpdates.length
  };

  if (!isInitialBaseline) {
    for (const ev of alertMgr.historyEvents) {
      const targetItem = itemsMap.get(Number(ev?.sku));
      if (targetItem && isDb404Kind(targetItem.kind)) {
        appendChangeLogEntry(targetItem, ev);
      }
    }
  }

  if (!DRY_RUN) {
    saveState(itemsMap, eanDict, summaryObj);
    saveHistoryEvents(prevHistoryEvents, isInitialBaseline ? [] : alertMgr.historyEvents);
  } else {
    console.log("[DRY-RUN] Summary:", JSON.stringify(summaryObj, null, 2));
  }

  if (!TG_BOT_TOKEN || activeRecipients.size === 0) return;

  if (alertMgr.overflowAlerts.length > 0) await sendTelegramText(formatOverflowDigest(alertMgr.overflowAlerts), true);
  if (alertMgr.boxOnlyUpdates.length > 0) await sendTelegramText(formatBoxOnlySummary(alertMgr.boxOnlyUpdates), true);

  if (scanRes.abortedBy403 || scanRes.stoppedByDeadline || scanRes.scannedCount === 0) {
    const errLines = [
      `<b>СБОЙ ВО ВРЕМЯ ПРОВЕРКИ FUNKO (${RANGE_START}–${RANGE_END})</b>`,
      `Время: ${escHtml(formatKztTime())} (${durationMin} мин)`
    ];
    if (scanRes.scannedCount === 0) errLines.push("• Проверено 0 SKU.");
    if (scanRes.abortedBy403) errLines.push("• Остановлено из-за HTTP 403.");
    if (scanRes.stoppedByDeadline) errLines.push("• Достигнут лимит времени.");
    await sendTelegramText(errLines.join("\n"), true, { adminOnly: true });
  }
  console.log(`[SINGLE] Done in ${durationMin}m. Scanned=${scanRes.scannedCount}, Alerts=${alertMgr.alertsMap.size}, BoxOnly=${alertMgr.boxOnlyUpdates.length}`);
}

// ===================== ENTRYPOINT =====================
async function main() {
  console.log(
    `[START] Funko Scanner v2.0 | mode=${RUN_MODE}${SHARD_ID ? ` shard=${SHARD_ID}` : ""} | ${formatKztTime()} | Range ${RANGE_START}-${RANGE_END}`
  );

  if (TEST_TELEGRAM_ONLY) {
    if (!TG_BOT_TOKEN || !TG_CHAT_ID) {
      console.error("[ERROR] TG_BOT_TOKEN or TG_CHAT_ID is empty!");
      process.exit(1);
    }
    await refreshRecipients(true);
    await sendTelegramText(
      `<b>Тест связи успешен</b>\n\nПараллельный сканер Funko (${TOTAL_RANGE_SHARDS + 1} потоков US + ${EU_SHARDS} EU + 12 EAN-баз, ${RANGE_START}–${RANGE_END}) подключён.\nВремя: ${escHtml(formatKztTime())}`
    );
    return;
  }

  if (RUN_MODE === "prepare") await runPrepareMode();
  else if (RUN_MODE === "shard") await runShardMode();
  else if (RUN_MODE === "merge") await runMergeMode();
  else await runSingleMode();
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch(async (err) => {
    console.error("[FATAL]", err);
    try {
      if (TG_BOT_TOKEN && ADMIN_CHAT_ID && !DRY_RUN) {
        await sendTelegramText(
          `<b>ОШИБКА АВТО-СКАНЕРА FUNKO (${escHtml(RUN_MODE)}${SHARD_ID ? ` #${SHARD_ID}` : ""})</b>\nВремя: ${escHtml(formatKztTime())}\nОшибка: <code>${escHtml(err?.message || String(err))}</code>`,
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
}
