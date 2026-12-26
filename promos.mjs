/**
 * Funko promotions watcher (US + Europe).
 * Runs once per scan in the "prepare" job. Sources:
 *   1. Europe: index of promo terms + one page per promotion
 *   2. US: one page with the terms of all promotions
 *   3. Sale sections from the category sitemaps (closed sections redirect to the home page)
 *   4. Number of items in the US "Sale" section
 * State lives in data/promo-state.json. A page that fails to load never causes an alert: its previous data is kept.
 */

const ORIGIN = "https://funko.com";
const EU_INDEX = "/gb/terms-and-conditions/terms-conditions.html";
const US_TERMS = "/funko-promo-terms-conditions/promo-terms-conditions.html";
const US_SALE = "/new-featured/sale/";
const REQUEST_GAP_MS = Number(process.env.PROMO_GAP_MS || 1200);
const FAIL_ALERT_AFTER = 6;

// Reused every year, but not always linked from the index
const EU_FIXED_TERMS = {
  "/gb/terms-and-conditions/Black-Friday-Sale.html": "Black Friday Sale",
  "/gb/terms-and-conditions/3-for-40-terms-and-conditions.html": "3 for £40",
  "/gb/terms-and-conditions/gift-with-purchase-terms-and-conditions.html": "Free Gift with Purchase",
  "/gb/terms-and-conditions/Pop-Yourself-Black-Friday-Offer.html": "50% Off Pop! Yourself"
};
const NOT_A_PROMO_RE =
  /general-terms|discount-code-terms|terms-conditions\.html|1-of-1|funatic|birthday-voucher|marketing-offer|fan-rewards-program|sms|limited-edition-access/i;
const FIXED_SECTIONS = ["/end-of-year-sale/", "/gb/end-of-year-sale/", "/promotions/end-of-year-clearance-sale/", "/gb/fan-rewards-sale/"];
const SALE_SECTION_RE = /sale|deal|friday|cyber|clearance|saving|save|promo|offer|vip|flash|bogo/i;
const VALIDITY_RE = /\b(?:offer|promotion|sale)\b[^.]*\bvalid\b|\bvalid (?:from|starting|beginning|until|through)\b|\bfrom [^.]*20\d\d/i;
const BENEFIT_RE = /(?:£|€|\$)\s?\d[^.]*(?:off|for|discount|free)|\d+% off|free gift|double fan rewards/i;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const M = MONTHS.map((m) => `${m}|${m.slice(0, 3)}`).join("|");

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function decode(s) {
  return String(s)
    .replace(/&nbsp;/g, " ")
    .replace(/&pound;/g, "£")
    .replace(/&euro;/g, "€")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/&#0*39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Inner HTML of the "legal-content" block, with nested <div>s balanced. "" when the page looks different. */
export function extractLegalContent(html) {
  const open = /<div[^>]*class="[^"]*\blegal-content\b[^"]*"[^>]*>/i.exec(html || "");
  if (!open) return "";
  const start = open.index + open[0].length;
  const re = /<(\/?)div\b[^>]*>/gi;
  re.lastIndex = start;
  let depth = 1;
  for (let m; (m = re.exec(html)); ) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index);
  }
  return "";
}

const HEADING = "\u0001"; // marks lines that were <h1>..<h6>

export function htmlToLines(html) {
  return decode(
    String(html)
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<h[1-6]\b[^>]*>/gi, `\n${HEADING}`)
      .replace(/<br\s*\/?>|<\/?(?:p|div|li|ul|ol|h[1-6]|table|tr)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .split("\n")
    .map(clean)
    .filter(Boolean);
}

/** Sentences, without breaking "a.m.", "p.m." and "www.funko.com". */
function sentences(line) {
  return line
    .replace(/\b([ap])\.m\.?/gi, "$1m")
    .split(/(?<=[.!?])\s+(?=[A-Z"“])/)
    .map(clean)
    .filter(Boolean);
}

function pacificOffsetHours(y, mo, d) {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(new Date(Date.UTC(y, mo, d, 12)))
  );
  return hour - 12;
}

/** "from 8:00am (GMT) on 30th November 2026 until 11:59pm (GMT) on 6th December 2026" -> { start, end } in ms (or null). */
export function parseValidity(text) {
  const t = clean(text).replace(/\b([ap])\.m\.?/gi, "$1m");
  const dateRe = new RegExp(`(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(${M})|(${M})\\s+(\\d{1,2})(?:st|nd|rd|th)?),?\\s+(20\\d\\d)`, "gi");
  const found = [];
  let segStart = 0;
  for (let m; (m = dateRe.exec(t)); ) {
    const seg = t.slice(segStart, m.index);
    // A time/zone may also follow the date: "June 9 2026 at 9am PT"
    const after = /^\s*(?:,|at)\s*[^A-Za-z]*\d{1,2}(?::\d\d)?\s*[ap]m[^.]{0,20}/i.exec(t.slice(dateRe.lastIndex))?.[0] || "";
    const times = [...`${seg} ${after}`.matchAll(/(\d{1,2})(?::(\d\d))?\s*([ap])m\b/gi)];
    const time = times[times.length - 1];
    const zone = /pacific|\bP[SD]?T\b/i.test(seg + after) ? "PT" : /\bBST\b/.test(seg + after) ? "BST" : "GMT";
    const y = Number(m[5]);
    const mo = MONTHS.findIndex((x) => x.startsWith((m[2] || m[3]).toLowerCase().slice(0, 3)));
    const d = Number(m[1] || m[4]);
    const isEnd = /\b(until|through|to|till|ends?)\b[^.]*$/i.test(seg);
    const h = time ? (Number(time[1]) % 12) + (time[3].toLowerCase() === "p" ? 12 : 0) : isEnd ? 23 : 0;
    const min = time ? Number(time[2] || 0) : isEnd ? 59 : 0;
    const off = zone === "PT" ? pacificOffsetHours(y, mo, d) : zone === "BST" ? 1 : 0;
    found.push({ ms: Date.UTC(y, mo, d, h - off, min), isEnd });
    segStart = dateRe.lastIndex;
  }
  const start = found.find((x) => !x.isEnd)?.ms ?? null;
  const end = found.find((x) => x.isEnd)?.ms ?? null;
  return { start, end };
}

/** Offers on a terms page: title = nearest short line above the validity sentence. */
export function parseOffers(lines, fallbackTitle = "") {
  const offers = [];
  let title = fallbackTitle;
  for (const raw of lines) {
    if (raw.startsWith(HEADING)) {
      const heading = clean(raw.slice(1));
      if (heading && !fallbackTitle) {
        title = heading;
        offers.push({ title, validity: "", benefits: [] }); // dates may follow, or be missing
      }
      continue;
    }
    const line = raw;
    const parts = sentences(line);
    const validity = parts.find((s) => VALIDITY_RE.test(s) && /20\d\d/.test(s));
    if (validity) {
      const last = offers[offers.length - 1];
      if (last && !last.validity && last.title === title) last.validity = validity.slice(0, 400);
      else if (!last || last.title !== title) offers.push({ title: title || "Акция Funko", validity: validity.slice(0, 400), benefits: [] });
    }
    const current = offers[offers.length - 1];
    if (!validity && !fallbackTitle && line.length <= 110 && !/[.:]$/.test(line)) {
      title = line; // bold paragraph used as a heading
      continue;
    }
    if (current) {
      for (const s of parts) {
        if (s !== validity && BENEFIT_RE.test(s) && s.length <= 220 && current.benefits.length < 3) current.benefits.push(s);
      }
    }
  }
  return offers;
}

function parseCategoryPaths(xml) {
  return [...String(xml).matchAll(/<loc>\s*https?:\/\/(?:www\.)?funko\.com([^<]+?)\s*<\/loc>/g)].map((m) => m[1]);
}

/** Collects the current picture. `ok` marks which sources were really read. */
async function collect(prev, fetchPage, log) {
  const cur = { offers: {}, sections: {}, sale: null, ok: { eu: false, us: false, sitemaps: false } };
  let blocked = false;
  const get = async (path, redirect = "follow") => {
    if (blocked) return { status: 0, body: "" };
    try {
      const r = await fetchPage(ORIGIN + path, redirect);
      if (r.status === 429 || r.status === 403) {
        blocked = true;
        log(`[PROMO] HTTP ${r.status} at ${path} — stopping promo check for this run`);
      }
      return r;
    } catch (e) {
      log(`[PROMO] ${path}: ${e?.message || e}`);
      return { status: 0, body: "" };
    } finally {
      await new Promise((r) => setTimeout(r, REQUEST_GAP_MS));
    }
  };

  // 1. Europe
  const index = extractLegalContent((await get(EU_INDEX)).body);
  const euPages = new Map(Object.entries(EU_FIXED_TERMS));
  if (index) {
    for (const m of index.matchAll(/<a\b[^>]*href="\s*([^"]+?)\s*"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const path = m[1].replace(/^https?:\/\/(?:www\.)?funko\.com/i, "");
      if (path.startsWith("/gb/") && !NOT_A_PROMO_RE.test(path)) euPages.set(path, clean(decode(m[2].replace(/<[^>]+>/g, ""))));
    }
    cur.ok.eu = true;
  }
  for (const [path, title] of euPages) {
    const content = extractLegalContent((await get(path)).body);
    if (!content) continue;
    const offer = parseOffers(htmlToLines(content), title)[0];
    cur.offers[`EU ${path}`] = { region: "EU", title, url: ORIGIN + path, validity: offer?.validity || "", benefits: offer?.benefits || [] };
  }

  // 2. US
  const us = extractLegalContent((await get(US_TERMS)).body);
  if (us) {
    cur.ok.us = true;
    for (const o of parseOffers(htmlToLines(us))) {
      cur.offers[`US ${o.title.toLowerCase()}`] = { region: "US", title: o.title, url: ORIGIN + US_TERMS, validity: o.validity, benefits: o.benefits };
    }
  }

  // 3. Sale sections
  const paths = new Set(FIXED_SECTIONS);
  const maps = [await get("/csitemap_category.xml"), await get("/csitemap_category_en_GB.xml")];
  if (maps.every((m) => m.status === 200 && m.body.includes("<urlset"))) {
    cur.ok.sitemaps = true;
    for (const p of maps.flatMap((m) => parseCategoryPaths(m.body))) if (SALE_SECTION_RE.test(p) && p !== US_SALE) paths.add(p);
  }
  for (const p of Object.keys(prev?.sections || {})) paths.add(p);
  for (const p of [...paths].slice(0, 40)) {
    const { status } = await get(p, "manual");
    if (status === 200) cur.sections[p] = "open";
    else if (status >= 300 && status < 400) cur.sections[p] = "closed";
    else if (status === 404) cur.sections[p] = "none";
  }

  // 4. Size of the US sale section
  const n = /\(([\d,]+)\)\s*Results/i.exec((await get(US_SALE)).body);
  if (n) cur.sale = Number(n[1].replace(/,/g, ""));
  return cur;
}

const pad = (n) => String(n).padStart(2, "0");
function kzt(ms) {
  const d = new Date(ms + 5 * 3600000);
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} KZT`;
}

function offerStatus(o, now) {
  const { start, end } = parseValidity(o.validity);
  if (end && end < now) return "ended";
  if (start && start > now) return "upcoming";
  return end ? "active" : "open-ended";
}

export function formatOffer(o, now = Date.now()) {
  const { start, end } = parseValidity(o.validity);
  const region = o.region === "EU" ? "ЕВРОПА" : "США";
  const state = !o.validity ? "сроки не указаны" : offerStatus(o, now) === "upcoming" ? "ещё не началась" : "уже действует";
  return [
    `<b>${esc(o.title)}</b> · ${region} · ${state}`,
    start ? `• Старт: <b>${kzt(start)}</b>` : "",
    end ? `• Конец: <b>${kzt(end)}</b>` : "",
    ...o.benefits.map((b) => `• ${esc(b)}`),
    o.validity ? `<i>${esc(o.validity)}</i>` : "",
    `<a href="${esc(o.url)}">Условия на Funko</a>`
  ]
    .filter(Boolean)
    .join("\n");
}

/** Pure comparison: previous state + fresh data -> { messages, state }. */
export function comparePromos(prev, cur, now = Date.now()) {
  const messages = [];
  const first = !prev;
  const state = {
    version: 1,
    checkedAt: new Date(now).toISOString(),
    offers: { ...(prev?.offers || {}) },
    sections: { ...(prev?.sections || {}) },
    sale: cur.sale ?? prev?.sale ?? null,
    sources: { ...(prev?.sources || {}) },
    failRuns: 0
  };

  for (const [key, o] of Object.entries(cur.offers)) {
    const old = prev?.offers?.[key];
    state.offers[key] = o;
    // A source read for the first time only fills the base
    const sourceKnown = prev?.sources?.[o.region.toLowerCase()];
    if (first || !sourceKnown || (old && (!o.validity || old.validity === o.validity))) continue;
    if (offerStatus(o, now) === "ended") continue;
    messages.push(`<b>${old?.validity ? "ИЗМЕНИЛИСЬ ДАТЫ АКЦИИ FUNKO" : "НОВАЯ АКЦИЯ FUNKO"}</b>\n${formatOffer(o, now)}`);
  }
  for (const src of ["eu", "us", "sitemaps"]) if (cur.ok[src]) state.sources[src] = true;

  const opened = [];
  for (const [path, now_] of Object.entries(cur.sections)) {
    const old = prev?.sections?.[path];
    state.sections[path] = now_;
    if (!first && prev?.sources?.sitemaps && now_ === "open" && old !== "open") opened.push(path);
  }
  if (opened.length > 0) {
    messages.push(
      [`<b>НА FUNKO ОТКРЫЛСЯ РАЗДЕЛ РАСПРОДАЖИ</b>`, ...opened.map((p) => `• ${p.startsWith("/gb/") ? "Европа" : "США"}: <a href="${esc(ORIGIN + p)}">${esc(p)}</a>`)].join("\n")
    );
  }

  if (!first && cur.sale !== null && prev.sale && cur.sale - prev.sale >= 80 && cur.sale >= prev.sale * 1.5) {
    messages.push(`<b>ПОХОЖЕ, НАЧАЛАСЬ РАСПРОДАЖА В США</b>\nТоваров в разделе Sale: ${prev.sale} -&gt; <b>${cur.sale}</b>\n<a href="${ORIGIN + US_SALE}">Открыть раздел</a>`);
  }

  if (!cur.ok.eu && !cur.ok.us) state.failRuns = (prev?.failRuns || 0) + 1;
  return { messages, state };
}

/** One-time message on the very first check. */
export function formatFirstRun(state, upcomingDrops = [], now = Date.now()) {
  const live = Object.values(state.offers).filter((o) => o.validity && parseValidity(o.validity).end && offerStatus(o, now) !== "ended");
  const future = Object.values(state.offers).filter((o) => o.validity && !parseValidity(o.validity).end && offerStatus(o, now) === "upcoming");
  const lines = ["<b>ПРОВЕРКА АКЦИЙ FUNKO ВКЛЮЧЕНА (США + ЕВРОПА)</b>"];
  const offers = [...live, ...future];
  lines.push(offers.length > 0 ? "Сейчас действуют или скоро начнутся:" : "Новых и предстоящих акций со сроками сейчас нет.");
  for (const o of offers.slice(0, 6)) lines.push("", formatOffer(o, now));

  if (upcomingDrops.length > 0) {
    lines.push("", "<b>УЖЕ НАЗНАЧЕННЫЕ СТАРТЫ В ЕВРОПЕ</b>");
    let lastAt = "";
    for (const d of upcomingDrops.slice(0, 40)) {
      if (d.at !== lastAt) lines.push("", `<b>${kzt(Date.parse(d.at))}</b>`);
      lastAt = d.at;
      lines.push(`• <code>${d.sku}</code> ${esc(d.title)}${d.price ? ` — ${esc(d.price)}` : ""}`);
    }
    if (upcomingDrops.length > 40) lines.push(`<i>... и ещё ${upcomingDrops.length - 40}</i>`);
  }
  return lines.join("\n");
}

/** Returns { messages, adminMessages, state }. Never throws. */
export async function checkPromotions({ prev, fetchPage, upcomingDrops = [], log = console.log }) {
  try {
    const cur = await collect(prev, fetchPage, log);
    const { messages, state } = comparePromos(prev, cur);
    log(`[PROMO] EU=${cur.ok.eu} US=${cur.ok.us} sitemaps=${cur.ok.sitemaps} | offers=${Object.keys(cur.offers).length} | sections=${Object.keys(cur.sections).length} | sale=${cur.sale} | alerts=${messages.length}`);
    const adminMessages = [];
    if (state.failRuns === FAIL_ALERT_AFTER) {
      adminMessages.push(`<b>ПРОВЕРКА АКЦИЙ НЕ РАБОТАЕТ</b>\nСтраницы с условиями не читаются уже ${FAIL_ALERT_AFTER} проходов подряд. Поиск фигурок это не затрагивает.`);
    }
    if (!prev) {
      if (!cur.ok.eu && !cur.ok.us) return { messages: [], adminMessages: [], state: null }; // try again next run
      messages.push(formatFirstRun(state, upcomingDrops));
    }
    return { messages, adminMessages, state };
  } catch (e) {
    log(`[PROMO] Failed: ${e?.stack || e}`);
    return { messages: [], adminMessages: [], state: null };
  }
}
