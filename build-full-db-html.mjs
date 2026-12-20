/**
 * Funko 404 Full Database Mobile-First Editorial HTML Builder
 * Runs automatically at the end of GitHub Actions merge to keep data/full-db.html.gz fresh
 * for instant (<2 ms CPU) /db delivery in Cloudflare Workers.
 */

const DEFAULT_HISTORY_URL = "https://raw.githubusercontent.com/bait82/Testmyfunko/main/data/history.json";
const DEFAULT_SUMMARY_URL = "https://raw.githubusercontent.com/bait82/Testmyfunko/main/data/latest-summary.json";
const DEFAULT_STATE_URL = "https://raw.githubusercontent.com/bait82/Testmyfunko/main/data/state.json.gz";
const DEFAULT_FULL_DB_HTML_GZ_URL = "https://raw.githubusercontent.com/bait82/Testmyfunko/main/data/full-db.html.gz";
const DEFAULT_FULL_DB_META_URL = "https://raw.githubusercontent.com/bait82/Testmyfunko/main/data/full-db-meta.json";
const FUNKO_JSON_BASE = "https://funko.com/on/demandware.store/Sites-FunkoUS-Site/en_US/Product-Variation?pid=";
const KZT_OFFSET_MS = 5 * 3600 * 1000;

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function calcEAN13(sku) {
  const s = String(sku || "");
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
  return "0" + base + ((10 - ((odd * 3 + even) % 10)) % 10);
}

function formatKztDate(isoStr, withTime = false) {
  const ms = Date.parse(isoStr);
  if (Number.isNaN(ms)) return "—";
  const d = new Date(ms + KZT_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  const datePart = `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}`;
  if (!withTime) return datePart;
  return `${datePart}.${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} KZT`;
}

function formatKztFilenameStamp(ms = Date.now()) {
  const d = new Date(ms + KZT_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}_${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}`;
}


// ===================== SHARED CLASSIFICATION & EDITORIAL THEME =====================
const EVENT_META = {
  new_photo_leak: { priority: 100, cat: "photos", badge: "НОВЫЙ СЛИВ С ФОТО", cls: "b-photo" },
  got_photos: { priority: 95, cat: "photos", badge: "ДОБАВЛЕНЫ ФОТО", cls: "b-photo" },
  went_live: { priority: 90, cat: "live", badge: "ВЫШЛА НА САЙТ", cls: "b-live" },
  limited_update: { priority: 85, cat: "limited", badge: "ЛИМИТКА / ТИРАЖ", cls: "b-lim" },
  new_series_figure: { priority: 80, cat: "new_cards", badge: "НОВАЯ СЕРИЯ", cls: "b-series" },
  field_update: { priority: 75, cat: "fields", badge: "ОБНОВЛЕНИЕ ДАННЫХ", cls: "b-field" },
  ean_unlocked: { priority: 68, cat: "ean", badge: "РАСКРЫТА ПО БАЗАМ EAN", cls: "b-ean" },
  new_extra_data: { priority: 62, cat: "new_cards", badge: "НОВАЯ 404 С ДАННЫМИ", cls: "b-new" },
  new_figure_in_series: { priority: 56, cat: "new_cards", badge: "НОВАЯ ФИГУРКА В СЕРИИ", cls: "b-new" },
  box_only_update: { priority: 20, cat: "box_only", badge: "ТОЛЬКО НОМЕР КОРОБКИ", cls: "b-box" }
};

function isRegularStoreOrExclusiveFlag(s) {
  const v = String(s || "").trim();
  if (!v) return false;
  return /^(?:retail(?:er)?\s+exclusives?|web\s+exclusives?|funko\s+(?:shop\s+)?exclusives?|exclusives?|pre-?order|coming\s+soon|new|in\s+stock|back\s+in\s+stock|sold\s+out)$/i.test(
    v
  );
}

function isTrueLimitedEvent(ev) {
  if (!ev) return false;
  if (typeof ev.pieceCount === "number" && ev.pieceCount > 0) return true;
  if (ev.loyaltyFlag && !isRegularStoreOrExclusiveFlag(ev.loyaltyFlag)) return true;
  if (/limited edition|\bsupreme\s+le\b|\belite\s+le\b|\bultra\s+le\b/i.test(`${ev.series || ""} ${ev.name || ""} ${ev.eanName || ""}`)) {
    return true;
  }
  const notesText = (Array.isArray(ev.notes) ? ev.notes : []).join(" ");
  if (/тираж|лимит/i.test(notesText) && !/Флаг:\s*Retail/i.test(notesText)) return true;
  return false;
}

function isTrueLimitedRecord(rec) {
  if (!rec) return false;
  if (typeof rec.loyaltyExclusivePieceCount === "number" && rec.loyaltyExclusivePieceCount > 0) return true;
  const lf = String(rec.loyaltyExclusiveFlag || "").trim();
  if (lf && !isRegularStoreOrExclusiveFlag(lf)) return true;
  const hay = `${rec.series || ""} ${rec.name || ""} ${rec.eanName || ""} ${rec.specialFeature || ""}`;
  return /limited edition|\bsupreme\s+le\b|\belite\s+le\b|\bultra\s+le\b|\bwhsl\s+le\b|\bdtc\s+le\b/i.test(hay);
}

function detectLimitedTier(rec) {
  const hay = `${rec.name || ""} ${rec.eanName || ""} ${rec.series || ""} ${rec.loyaltyExclusiveFlag || ""}`;
  if (/\bultra\s+le\b|\bultra\b/i.test(hay)) return { label: "Ultra LE", cls: "tier-ultra" };
  if (/\belite\s+le\b|\belite\b/i.test(hay)) return { label: "Elite LE", cls: "tier-elite" };
  if (/\bsupreme\s+le\b|\bsupreme\b/i.test(hay)) return { label: "Supreme LE", cls: "tier-supreme" };
  if (typeof rec.loyaltyExclusivePieceCount === "number" && rec.loyaltyExclusivePieceCount > 0) {
    return { label: `${Number(rec.loyaltyExclusivePieceCount).toLocaleString("ru-RU")} шт.`, cls: "tier-ultra" };
  }
  const lf = String(rec.loyaltyExclusiveFlag || "").trim();
  if (lf && !isRegularStoreOrExclusiveFlag(lf)) return { label: lf, cls: "tier-supreme" };
  return { label: "Limited LE", cls: "tier-supreme" };
}

function detectReleaseQuarter(rec) {
  const hay = `${rec.series || ""} ${rec.dropInfo || ""} ${rec.preSaleDate || ""}`;
  const qm = hay.match(/\b(202\d)\s*(Q[1-4])\b/i) || hay.match(/\b(Q[1-4])\s*(202\d)\b/i);
  if (qm) {
    return /^202\d/.test(qm[1]) ? `${qm[1]} ${qm[2].toUpperCase()}` : `${qm[2]} ${qm[1].toUpperCase()}`;
  }
  const eta = String(rec.eanExactEta || "").trim();
  const ym = eta.match(/^(\d{4})-(\d{2})/);
  if (ym) {
    const q = Math.ceil(Number(ym[2]) / 3);
    return `${ym[1]} Q${q}`;
  }
  return "—";
}

function normalizeSourceName(src) {
  const s = String(src || "").trim();
  if (!s) return "";
  if (/^dobr/i.test(s)) return "Dobré-Knihy";
  if (/^dsmodellismo/i.test(s)) return "DSModellismo";
  if (/^mystery/i.test(s)) return "MysteryCollective";
  if (/^innelec/i.test(s)) return "Innelec";
  if (/^pokebreak/i.test(s)) return "Pokebreak";
  if (/^palletfly/i.test(s)) return "Palletfly";
  if (/^elbenwald/i.test(s)) return "Elbenwald";
  if (/^knihy/i.test(s)) return "KnihyDobrovsky";
  if (/^heo$/i.test(s)) return "Heo";
  if (/^ibs$/i.test(s)) return "IBS";
  return s;
}

const GOOGLE_FONTS_LINK = `<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&family=Playfair+Display:ital,wght@0,700;1,400;1,600&display=swap" rel="stylesheet" />`;

const SHARED_EDITORIAL_CSS = `
:root {
  --pad-x: clamp(14px, 4.5vw, 72px);
  --paper: #FFFFFF;
  --surface: #F8FAFC;
  --band: #EEF2F7;
  --ink: #0F172A;
  --ink2: #334155;
  --mute: #475569;
  --hair: #CBD5E1;
  --hair-soft: #E2E8F0;
  --accent: #1D4ED8;
  --accent-text: #1E3A8A;
  --accent-bg: #EFF6FF;
  --accent-2: #B91C1C;
  --accent-2-text: #991B1B;
  --accent-2-bg: #FEF2F2;
  --glow-text: #065F46;
  --glow-bg: #ECFDF5;
  --spec-text: #5B21B6;
  --spec-bg: #F5F3FF;
}
*, *::before, *::after { box-sizing: border-box; }
html {
  scroll-behavior: smooth;
  background: var(--paper);
  color: var(--ink);
  font-family: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 15.5px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
}
body {
  margin: 0;
  padding: 28px var(--pad-x) 76px;
  background: var(--paper);
  color: var(--ink);
  overflow-x: clip;
}
.page { max-width: 1180px; margin: 0 auto; }
h1 {
  font-family: 'Playfair Display', Georgia, serif;
  font-weight: 700;
  font-size: clamp(28px, 4.8vw, 56px);
  line-height: 1.08;
  letter-spacing: -0.025em;
  margin: 0 0 12px;
  color: var(--ink);
  text-wrap: pretty;
}
h2 {
  font-family: 'Playfair Display', Georgia, serif;
  font-weight: 700;
  font-size: clamp(22px, 3vw, 34px);
  line-height: 1.15;
  letter-spacing: -0.02em;
  margin: 0 0 8px;
  color: var(--ink);
}
h3 {
  font-family: 'Inter', system-ui, sans-serif;
  font-weight: 700;
  font-size: 15.5px;
  line-height: 1.3;
  margin: 0;
  color: var(--ink);
}
a { color: var(--accent-text); }

/* Hero */
.hero {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 16px 36px;
  align-items: end;
  padding-bottom: 22px;
  border-bottom: 2px solid var(--ink);
}
.hero-deck {
  font-size: 15px;
  line-height: 1.55;
  color: var(--ink2);
  max-width: 64ch;
  margin: 0;
}
.hero-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin-top: 10px;
  font-family: 'JetBrains Mono', ui-monospace, Consolas, monospace;
  font-size: 12px;
  color: var(--mute);
}
.hero-num-wrap { text-align: right; }
.hero-num {
  font-family: 'Playfair Display', Georgia, serif;
  font-weight: 700;
  font-size: clamp(50px, 7.5vw, 96px);
  line-height: 0.88;
  letter-spacing: -0.03em;
  color: var(--accent-text);
  display: block;
}
.hero-num-cap {
  font-size: 12.5px;
  color: var(--mute);
  margin-top: 6px;
  display: block;
}

/* Open 4-column hairline metrics strip */
.metrics-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 16px 24px;
  padding: 16px 0 18px;
  border-bottom: 1px solid var(--hair);
}
.metric-item { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.metric-val {
  font-family: 'JetBrains Mono', ui-monospace, Consolas, monospace;
  font-size: 22px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.2;
}
.metric-val.le-val { color: var(--accent-2-text); }
.metric-val.ch-val { color: var(--accent-text); }
.metric-val.gw-val { color: var(--glow-text); }
.metric-val.sp-val { color: var(--spec-text); }
.metric-lbl { font-size: 12.5px; color: var(--mute); line-height: 1.3; }

/* Sticky Smartphone-First Filter Bar */
.controls-sticky {
  position: sticky;
  top: 0;
  z-index: 40;
  margin-inline: calc(-1 * var(--pad-x));
  padding: 10px var(--pad-x) 10px;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--hair);
}
.controls-inner { max-width: 1180px; margin: 0 auto; }
.search-row { display: flex; gap: 8px; align-items: center; }
.search-wrap { position: relative; flex: 1 1 auto; min-width: 0; }
.search-input {
  width: 100%;
  height: 42px;
  padding: 0 36px 0 12px;
  font-family: inherit;
  font-size: 16px;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--hair);
  border-radius: 6px;
  outline: none;
  -webkit-appearance: none;
}
.search-input:focus { border-color: var(--accent); background: var(--paper); }
.search-clear {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  width: 32px;
  height: 32px;
  border: none;
  background: transparent;
  color: var(--mute);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  display: none;
}
.search-clear.show { display: inline-flex; align-items: center; justify-content: center; }
.filter-toggle-btn {
  display: none;
  height: 42px;
  padding: 0 12px;
  border: 1px solid var(--hair);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  align-items: center;
  gap: 6px;
}
.filter-toggle-btn.has-active { border-color: var(--accent); color: var(--accent-text); background: var(--accent-bg); }
.filter-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 99px;
  background: var(--accent);
  color: #fff;
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
}

.pill-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 33px;
  padding: 5px 11px;
  border: 1px solid var(--hair);
  border-radius: 999px;
  background: var(--paper);
  color: var(--ink2);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
  flex: 0 0 auto;
}
.pill:hover { border-color: var(--ink); color: var(--ink); }
.pill.active { background: var(--ink); border-color: var(--ink); color: #fff; }
.pill.active .pill-cnt { color: #CBD5E1; }
.pill-cnt {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 11.5px;
  color: var(--mute);
}

.extra-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
  align-items: center;
}
.flt-select {
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--hair);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: inherit;
  font-size: 13.5px;
  max-width: 100%;
  flex: 1 1 160px;
  min-width: 140px;
}
.flt-select:focus { border-color: var(--accent); outline: none; }
.reset-btn {
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--hair);
  border-radius: 6px;
  background: var(--surface);
  color: var(--mute);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.reset-btn:hover { border-color: var(--ink); color: var(--ink); }

.status-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 6px 14px;
  margin-top: 8px;
  font-size: 12.5px;
  color: var(--mute);
}
.status-bar strong { color: var(--ink); font-family: 'JetBrains Mono', monospace; }
.jump-link {
  color: var(--accent-text);
  text-decoration: none;
  font-weight: 500;
  border-bottom: 1px solid transparent;
}
.jump-link:hover { border-bottom-color: var(--accent); }

/* Legend */
.legend-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 20px;
  padding: 12px 0 0;
  font-size: 12.5px;
  color: var(--mute);
}
.legend-bar code {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 12px;
  color: var(--ink);
}

/* Distribution Chart (Responsive Editorial Horizontal Bars) */
.chart-box {
  margin-top: 24px;
  border-top: 1px solid var(--hair);
  border-bottom: 1px solid var(--hair-soft);
  padding: 14px 0 16px;
}
.chart-summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-weight: 700;
  font-size: 16px;
  color: var(--ink);
}
.chart-summary::-webkit-details-marker { display: none; }
.chart-summary-hint {
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
  font-weight: 500;
  color: var(--mute);
}
.bar-chart { margin-top: 14px; display: flex; flex-direction: column; gap: 9px; }
.bar-item {
  display: grid;
  grid-template-columns: minmax(120px, 210px) minmax(0, 1fr) 52px;
  gap: 10px;
  align-items: center;
  cursor: pointer;
  padding: 2px 0;
}
.bar-item:hover .bar-label { color: var(--accent-text); }
.bar-label {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--ink);
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bar-item.is-primary .bar-label { font-weight: 600; }
.bar-track { height: 20px; background: var(--surface); border-radius: 2px; overflow: hidden; }
.bar-fill { height: 100%; background: #64748B; border-radius: 2px; min-width: 4px; }
.bar-item.is-primary .bar-fill { background: var(--accent); }
.bar-item.is-le .bar-fill { background: var(--accent-2); }
.bar-item.is-glow .bar-fill { background: #059669; }
.bar-val {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}
.bar-item.is-primary .bar-val { color: var(--accent-text); }
.bar-item.is-le .bar-val { color: var(--accent-2-text); }

/* Inline typographic tags (funko_pop_153.html signature style) */
.tag {
  font-size: 12px;
  font-weight: 600;
  margin-left: 5px;
  white-space: nowrap;
}
.tag::before { content: "· "; color: var(--mute); font-weight: 400; }
.tag-chase, .tag-le { color: var(--accent-2-text); }
.tag-glow, .tag-photo, .tag-live { color: var(--glow-text); }
.tag-spec, .tag-series { color: var(--spec-text); }
.tag-cobalt { color: var(--accent-text); }
.tag-mute { color: var(--mute); font-weight: 400; }
.item-kind {
  font-family: 'Playfair Display', Georgia, serif;
  font-style: italic;
  font-size: 13.5px;
  color: var(--ink2);
  margin-left: 4px;
}

/* Fullscreen Lightbox */
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(15, 23, 42, 0.9);
  display: none;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.lightbox.open { display: flex; }
.lightbox img {
  max-width: 96vw;
  max-height: 80vh;
  object-fit: contain;
  background: #fff;
  border-radius: 4px;
}
.lb-bar {
  margin-top: 12px;
  display: flex;
  gap: 10px;
  align-items: center;
  color: #fff;
  font-size: 13px;
}
.lb-btn {
  padding: 8px 14px;
  border: 1px solid rgba(255,255,255,0.35);
  border-radius: 6px;
  background: rgba(255,255,255,0.12);
  color: #fff;
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
}

.empty-filter {
  display: none;
  text-align: center;
  padding: 36px 16px;
  border-top: 1px solid var(--hair);
  border-bottom: 1px solid var(--hair);
  color: var(--mute);
  margin-top: 20px;
}

/* Smartphone Overrides */
@media screen and (max-width: 719px) {
  body { padding: 18px 14px 64px; }
  .controls-sticky { margin-inline: -14px; padding: 8px 14px 8px; }
  .hero { grid-template-columns: 1fr; gap: 10px; padding-bottom: 16px; }
  .hero-num-wrap { text-align: left; display: flex; align-items: baseline; gap: 10px; }
  .hero-num { font-size: 46px; }
  .hero-num-cap { margin-top: 0; }
  .metrics-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; padding: 12px 0 14px; }
  .metric-val { font-size: 19px; }
  .filter-toggle-btn { display: inline-flex; }
  .pill-strip { flex-wrap: nowrap; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; padding-bottom: 2px; }
  .pill-strip::-webkit-scrollbar { display: none; }
  .extra-filters { display: none; padding-top: 4px; }
  .extra-filters.open { display: grid; grid-template-columns: 1fr; gap: 8px; }
  .flt-select { font-size: 16px; height: 40px; width: 100%; }
  .reset-btn { height: 40px; width: 100%; }
}
@media screen and (max-width: 520px) {
  .bar-item { grid-template-columns: minmax(0, 1fr) 44px; gap: 2px 8px; }
  .bar-label { grid-column: 1 / -1; text-align: left; font-size: 13px; }
  .bar-track { height: 14px; }
}
`;


// ===================== FULL DATABASE (/db) MOBILE EDITORIAL HTML EXPORTER =====================
export function buildFullDbHtmlPackage(stateData, options = {}) {
  const rawItems = Array.isArray(stateData?.items) ? stateData.items : [];
  const validInitialTabs = new Set(["all", "named", "photos", "limited", "chase", "glow", "flocked", "eta", "unnamed", "live"]);
  const initialTab = validInitialTabs.has(options.initialTab) ? options.initialTab : "all";

  const seriesDict = [];
  const seriesIdxMap = new Map();
  const getSeriesIdx = (s) => {
    const clean = String(s || "").trim() || "Без серии";
    let idx = seriesIdxMap.get(clean);
    if (idx === undefined) {
      idx = seriesDict.length;
      seriesIdxMap.set(clean, idx);
      seriesDict.push(clean);
    }
    return idx;
  };

  const sourceDict = [];
  const sourceIdxMap = new Map();
  const getSourceIdx = (s) => {
    const clean = normalizeSourceName(s);
    if (!clean) return -1;
    let idx = sourceIdxMap.get(clean);
    if (idx === undefined) {
      idx = sourceDict.length;
      sourceIdxMap.set(clean, idx);
      sourceDict.push(clean);
    }
    return idx;
  };

  const rows = [];
  const limitedRows = [];
  const sourceCounts = new Map();

  let active404 = 0;
  let wentLiveCount = 0;
  let namedCount = 0;
  let photoCount = 0;
  let eanDecodedCount = 0;
  let limitedCount = 0;
  let limitedNamedCount = 0;
  let chaseCount = 0;
  let glowCount = 0;
  let flockedCount = 0;
  let etaCount = 0;
  let unnamedCount = 0;
  let minSku = Infinity;
  let maxSku = 0;

  for (let i = 0; i < rawItems.length; i++) {
    const r = rawItems[i];
    if (!r || !r.sku) continue;
    const k = String(r.kind || "");
    let kindIdx = -1;
    if (k === "404_leak_photo") kindIdx = 0;
    else if (k === "404_extra_data") kindIdx = 1;
    else if (k === "404_plain") kindIdx = 2;
    else if (k === "went_live") kindIdx = 3;
    else continue;

    const sku = Number(r.sku);
    const isWentLive = kindIdx === 3;
    if (isWentLive) {
      wentLiveCount++;
    } else {
      active404++;
      if (sku < minSku) minSku = sku;
      if (sku > maxSku) maxSku = sku;
    }

    const name = String(r.name || "").trim();
    const eanName = String(r.eanName || "").trim();
    const hasName = Boolean(name || eanName);
    const imgs = Array.isArray(r.images) ? r.images.filter(Boolean) : [];
    const hasPhotos = Boolean(r.hasPhotos || imgs.length > 0);
    const box = String(r.boxNumber || r.eanBoxNumber || "").trim();
    const seriesStr = String(r.series || "").trim() || "Без серии";
    const seriesIdx = getSeriesIdx(seriesStr);
    const price = String(r.priceFormatted || "").trim();

    const rawLoy = String(r.loyaltyExclusiveFlag || "").trim();
    const cleanLoy = isRegularStoreOrExclusiveFlag(rawLoy) ? "" : rawLoy;
    const cleanExcl =
      String(r.exclusivity || r.retailerName || "").trim() ||
      (/exclusive/i.test(rawLoy) && !/limited/i.test(rawLoy) ? rawLoy : "");

    const isLimited = isTrueLimitedRecord(r);
    const textCheck = `${name} ${eanName} ${r.specialFeature || ""} ${cleanExcl}`;
    const isChase = Boolean(r.isChase || r.eanHasChaseHint || (hasName && /\bchase\b|w\/\s*ch\b|w\/\s*chase|with\s+chase/i.test(textCheck)));
    const isGlow = Boolean(r.eanHasGitdHint || (hasName && /\bglow\b|\bgitd\b/i.test(textCheck)));
    const isFlocked = Boolean(r.eanHasFlockedHint || (hasName && /\bflocked\b/i.test(textCheck)));
    const eta = String(r.eanExactEta || r.dropInfo || r.preSaleDate || r.shipDateMsg || "").trim();
    const hasEta = Boolean(eta);

    const srcIdxs = [];
    if (name) {
      const fIdx = getSourceIdx("Funko");
      srcIdxs.push(fIdx);
      if (!isWentLive) sourceCounts.set("Funko", (sourceCounts.get("Funko") || 0) + 1);
    }
    if (eanName) {
      if (!isWentLive) eanDecodedCount++;
      const rawSrcs = Array.isArray(r.eanSources) && r.eanSources.length > 0 ? r.eanSources : ["EAN"];
      for (const s of rawSrcs) {
        const normS = normalizeSourceName(s);
        const sIdx = getSourceIdx(normS);
        if (sIdx >= 0 && !srcIdxs.includes(sIdx)) {
          srcIdxs.push(sIdx);
          if (!isWentLive) sourceCounts.set(normS, (sourceCounts.get(normS) || 0) + 1);
        }
      }
    }

    if (!isWentLive) {
      if (hasName) namedCount++;
      else unnamedCount++;
      if (hasPhotos) photoCount++;
      if (isLimited) {
        limitedCount++;
        if (hasName) limitedNamedCount++;
      }
      if (isChase) chaseCount++;
      if (isGlow) glowCount++;
      if (isFlocked) flockedCount++;
      if (hasEta) etaCount++;
    }

    let flags = 0;
    if (hasPhotos) flags |= 1;
    if (hasName) flags |= 2;
    if (isLimited) flags |= 4;
    if (isChase) flags |= 8;
    if (isGlow) flags |= 16;
    if (isFlocked) flags |= 32;
    if (isWentLive) flags |= 64;
    if (hasEta) flags |= 128;
    if (cleanExcl) flags |= 256;

    // Build compact meta only if non-empty fields exist
    const meta = {};
    if (imgs.length > 0) meta.im = imgs;
    if (srcIdxs.length > 0) meta.sr = srcIdxs;
    if (cleanExcl) meta.ex = cleanExcl;
    if (cleanLoy) meta.ly = cleanLoy;
    if (typeof r.loyaltyExclusivePieceCount === "number" && r.loyaltyExclusivePieceCount > 0) meta.pc = r.loyaltyExclusivePieceCount;
    if (eta) meta.et = eta;
    if (r.license && r.license.trim().toLowerCase() !== seriesStr.toLowerCase()) meta.lc = String(r.license).trim();
    if (r.specialFeature) meta.sf = String(r.specialFeature).trim();
    if (r.figureHeight) meta.fh = String(r.figureHeight).trim();
    if (r.pdpLink && r.pdpLink !== `https://funko.com/${sku}.html`) meta.pl = r.pdpLink;
    if (r.eanLinks && typeof r.eanLinks === "object") {
      const activeLinks = [];
      for (const [lk, lv] of Object.entries(r.eanLinks)) {
        if (lv && typeof lv === "string" && lv.startsWith("http")) {
          activeLinks.push([normalizeSourceName(lk), lv]);
        }
      }
      if (activeLinks.length > 0) meta.el = activeLinks;
    }

    const hasMeta = Object.keys(meta).length > 0;
    rows.push([sku, kindIdx, box, name, eanName, seriesIdx, price, flags, hasMeta ? meta : 0]);

    if (isLimited && !isWentLive) {
      const tier = detectLimitedTier(r);
      const quarter = detectReleaseQuarter(r);
      limitedRows.push({
        sku,
        quarter,
        box,
        title: name || eanName || `${seriesStr} (SKU ${sku})`,
        hasName,
        tierLabel: tier.label,
        tierCls: tier.cls,
        isChase,
        isGlow,
        isFlocked,
        hasPhotos,
        img: imgs[0] || ""
      });
    }
  }

  // Sort Limited Editions: named first, then by quarter asc, then box asc, then SKU asc
  limitedRows.sort((a, b) => {
    if (a.hasName !== b.hasName) return a.hasName ? -1 : 1;
    if (a.quarter !== b.quarter) {
      if (a.quarter === "—") return 1;
      if (b.quarter === "—") return -1;
      return a.quarter.localeCompare(b.quarter);
    }
    const ba = Number(a.box) || 999999;
    const bb = Number(b.box) || 999999;
    if (ba !== bb) return ba - bb;
    return a.sku - b.sku;
  });

  // Sort compact rows default: photos desc, named desc, sku desc
  rows.sort((a, b) => {
    const pa = a[7] & 1 ? 1 : 0;
    const pb = b[7] & 1 ? 1 : 0;
    if (pb !== pa) return pb - pa;
    const na = a[7] & 2 ? 1 : 0;
    const nb = b[7] & 2 ? 1 : 0;
    if (nb !== na) return nb - na;
    return b[0] - a[0];
  });

  // Build Source Distribution Bar Chart (matches funko_pop_153.html horizontal bar aesthetic!)
  const chartBars = [];
  const sortedSources = Array.from(sourceCounts.entries()).sort((a, b) => b[1] - a[1]);
  for (let i = 0; i < sortedSources.length && chartBars.length < 9; i++) {
    const [srcName, cnt] = sortedSources[i];
    chartBars.push({
      label: srcName,
      cnt,
      kind: i === 0 ? "is-primary" : "",
      filterType: "source",
      filterVal: srcName
    });
  }
  if (limitedCount > 0) {
    chartBars.push({
      label: "Limited Edition (все)",
      cnt: limitedCount,
      kind: "is-le",
      filterType: "tab",
      filterVal: "limited"
    });
  }
  if (photoCount > 0) {
    chartBars.push({
      label: "С официальными фото",
      cnt: photoCount,
      kind: "is-glow",
      filterType: "tab",
      filterVal: "photos"
    });
  }
  const maxBarVal = Math.max(1, ...chartBars.map((b) => b.cnt));
  const chartHtml = chartBars
    .map((b) => {
      const pct = Math.max(1.5, Math.round((b.cnt / maxBarVal) * 1000) / 10);
      return `<div class="bar-item ${b.kind}" data-chart-type="${escHtml(b.filterType)}" data-chart-val="${escHtml(b.filterVal)}" title="Нажми для фильтрации: ${escHtml(b.label)} (${b.cnt})">
        <span class="bar-label">${escHtml(b.label)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
        <span class="bar-val">${b.cnt}</span>
      </div>`;
    })
    .join("");

  const leTableRowsHtml = limitedRows
    .map((lr) => {
      const tags = [];
      if (lr.hasPhotos) tags.push(`<span class="tag tag-photo">Фото</span>`);
      if (lr.isChase) tags.push(`<span class="tag tag-chase">Chase</span>`);
      if (lr.isGlow) tags.push(`<span class="tag tag-glow">Glow</span>`);
      if (lr.isFlocked) tags.push(`<span class="tag tag-spec">Flocked</span>`);
      if (!lr.hasName) tags.push(`<span class="tag tag-mute">имя скрыто</span>`);
      return `<tr class="le-row${lr.hasName ? "" : " le-unnamed"}" data-jump-sku="${lr.sku}">
        <td class="q-cell">${escHtml(lr.quarter)}</td>
        <td class="num-cell${lr.box ? "" : " muted-num"}">${lr.box ? `#${escHtml(lr.box)}` : "б/н"}</td>
        <td class="name-cell"><strong>${escHtml(lr.title)}</strong></td>
        <td class="tier-cell"><span class="${lr.tierCls}">${escHtml(lr.tierLabel)}</span></td>
        <td class="tags-cell">${tags.length ? tags.join(" ") : "—"}</td>
        <td class="sku-cell"><a href="#catalog" class="le-sku-link" data-jump-sku="${lr.sku}">${lr.sku}</a></td>
      </tr>`;
    })
    .join("");

  const updatedAtStr = formatKztDate(stateData?.updatedAt || new Date().toISOString(), true);
  const rangeStr = minSku < Infinity ? `${minSku}–${maxSku}` : "91000–105000";

  const payload = {
    S: seriesDict,
    R: sourceDict,
    D: rows,
    initTab: initialTab
  };

  const html = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Полная база Funko 404 — ${active404} позиций</title>
${GOOGLE_FONTS_LINK}
<style>
${SHARED_EDITORIAL_CSS}

/* Full-bleed Limited Edition Band (funko_pop_153.html) */
.full-bleed {
  margin-inline: calc(-1 * var(--pad-x));
  padding: 26px var(--pad-x) 30px;
}
.le-band {
  margin-top: 24px;
  background: var(--band);
  border-top: 1px solid var(--hair);
  border-bottom: 1px solid var(--hair);
}
.le-inner { max-width: 1180px; margin: 0 auto; }
.le-head-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px 16px;
}
.le-controls { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 14px; }
.le-btn {
  padding: 5px 11px;
  border: 1px solid var(--hair);
  border-radius: 999px;
  background: var(--paper);
  color: var(--ink2);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.le-btn.active { background: var(--accent-2); border-color: var(--accent-2); color: #fff; }
.table-wrap { width: 100%; overflow-x: auto; }
table.le-table { width: 100%; border-collapse: collapse; font-size: 14px; text-align: left; }
.le-table thead th {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--mute);
  padding: 8px 10px 8px 0;
  border-bottom: 2px solid var(--ink);
}
.le-table tbody td {
  padding: 8px 10px 8px 0;
  border-bottom: 1px solid var(--hair);
  vertical-align: top;
  color: var(--ink);
}
.le-table tbody tr { cursor: pointer; }
.le-table tbody tr:hover { background: rgba(255, 255, 255, 0.55); }
.le-table.hide-unnamed tr.le-unnamed { display: none; }
.q-cell, .num-cell, .sku-cell {
  font-family: 'JetBrains Mono', monospace;
  font-size: 12.5px;
  white-space: nowrap;
}
.q-cell { color: var(--mute); }
.num-cell { font-weight: 600; color: var(--accent-text); }
.muted-num { color: var(--mute) !important; font-weight: 400 !important; }
.sku-cell { text-align: right; padding-right: 0 !important; }
.le-table thead th:last-child { text-align: right; padding-right: 0; }
.le-sku-link { color: var(--accent-text); text-decoration: none; font-weight: 600; }
.tier-cell { white-space: nowrap; font-size: 12.5px; font-weight: 600; }
.tier-ultra { color: var(--accent-2-text); }
.tier-elite { color: var(--spec-text); }
.tier-supreme { color: var(--ink2); }
.tags-cell .tag { margin-left: 0; margin-right: 6px; }
.tags-cell .tag::before { content: ""; }

/* Open Multi-Column Series Grid (0 boxed cards, funko_pop_153.html style) */
.catalog-sec { margin-top: 28px; }
.sec-head-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 2px solid var(--ink);
  margin-bottom: 20px;
}
.sec-head-row h2 { margin: 0; }
.sec-total {
  font-family: 'JetBrains Mono', monospace;
  font-size: 14px;
  font-weight: 600;
  color: var(--mute);
  white-space: nowrap;
}
.series-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 28px 40px;
}
.series-grid.flat-mode {
  grid-template-columns: minmax(0, 920px);
  gap: 0;
}
.series-group {
  border-top: 1px solid var(--hair);
  padding-top: 12px;
  min-width: 0;
}
.series-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.series-head h3 { overflow-wrap: break-word; min-width: 0; }
.series-cnt {
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
  color: var(--mute);
  white-space: nowrap;
}
.leak-list { list-style: none; margin: 0; padding: 0; }
.leak-item { border-bottom: 1px solid var(--hair-soft); }
.leak-item:last-child { border-bottom: none; }
.leak-row {
  display: grid;
  grid-template-columns: 54px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: baseline;
  padding: 8px 0;
  font-size: 14.5px;
  line-height: 1.4;
  cursor: pointer;
}
.leak-row.has-thumb {
  grid-template-columns: 42px 52px minmax(0, 1fr) auto;
  align-items: center;
}
.leak-row:hover { background: var(--surface); }
.row-thumb {
  width: 40px;
  height: 40px;
  object-fit: contain;
  background: #fff;
  border: 1px solid var(--hair-soft);
  border-radius: 3px;
  padding: 2px;
}
.item-box {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 13px;
  font-weight: 600;
  color: var(--accent-text);
  white-space: nowrap;
}
.item-main { color: var(--ink); overflow-wrap: break-word; min-width: 0; }
.unnamed-lbl { color: var(--mute); font-weight: 400; }
.item-sku {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 12px;
  color: var(--mute);
  white-space: nowrap;
}
.row-series-sub {
  display: block;
  font-size: 12px;
  color: var(--mute);
  margin-top: 1px;
}

/* Inline Detail Drawer on Tap */
.detail-drawer {
  background: var(--surface);
  border-top: 1px solid var(--hair-soft);
  border-left: 3px solid var(--accent);
  padding: 12px 12px 14px;
  margin-bottom: 6px;
}
.drawer-photos {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  padding-bottom: 10px;
  margin-bottom: 10px;
  border-bottom: 1px solid var(--hair-soft);
}
.drawer-photo-btn {
  flex: 0 0 auto;
  width: 96px;
  height: 96px;
  border: 1px solid var(--hair);
  border-radius: 4px;
  background: #fff;
  padding: 4px;
  cursor: pointer;
}
.drawer-photo-btn img { width: 100%; height: 100%; object-fit: contain; }
.drawer-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px 14px;
  font-size: 12.5px;
  margin-bottom: 10px;
}
.dg-item span { display: block; font-size: 11px; color: var(--mute); text-transform: uppercase; letter-spacing: 0.02em; }
.dg-item strong { color: var(--ink); font-family: 'JetBrains Mono', monospace; font-size: 12.5px; word-break: break-word; }
.dg-item strong.txt { font-family: inherit; font-weight: 600; }
.drawer-links { display: flex; flex-wrap: wrap; gap: 6px 12px; font-size: 13px; }
.drawer-link {
  color: var(--accent-text);
  text-decoration: none;
  font-weight: 600;
  border-bottom: 1px solid var(--hair);
}
.drawer-link:hover { border-bottom-color: var(--accent); }

/* Pagination */
.pager {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 24px;
  padding-top: 18px;
  border-top: 1px solid var(--hair);
}
.pager-btn {
  padding: 10px 20px;
  border: 1px solid var(--ink);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.pager-btn:hover { background: var(--ink); color: #fff; }
.pager-btn.sec { border-color: var(--hair); color: var(--mute); }
.pager-btn.sec:hover { border-color: var(--ink); color: var(--ink); background: var(--surface); }

@media screen and (max-width: 960px) {
  .series-grid { grid-template-columns: 1fr; gap: 22px; }
}
@media screen and (max-width: 719px) {
  .full-bleed { margin-inline: -14px; padding: 20px 14px 24px; }
  /* Convert LE table into clean stacked mobile rows — zero horizontal overflow */
  .le-table thead { display: none; }
  .le-table, .le-table tbody, .le-table tr, .le-table td { display: block; width: 100%; }
  .le-table tr {
    padding: 9px 0;
    border-bottom: 1px solid var(--hair);
    display: flex;
    flex-wrap: wrap;
    gap: 2px 10px;
    align-items: baseline;
  }
  .le-table tbody td { border: none; padding: 0; width: auto; }
  .le-table .name-cell { flex: 1 0 100%; order: 2; font-size: 14.5px; margin: 2px 0; }
  .le-table .num-cell { order: 1; }
  .le-table .q-cell { order: 1; }
  .le-table .sku-cell { order: 1; margin-left: auto; text-align: right; }
  .le-table .tier-cell { order: 3; }
  .le-table .tags-cell { order: 4; }
}
@media screen and (max-width: 520px) {
  .leak-row { grid-template-columns: 48px minmax(0, 1fr) auto; gap: 6px; padding: 10px 0; }
  .leak-row.has-thumb { grid-template-columns: 38px 46px minmax(0, 1fr) auto; }
  .row-thumb { width: 36px; height: 36px; }
  .item-main { font-size: 14px; }
  .drawer-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
</head>
<body>
<div class="page">
  <header class="hero">
    <div>
      <h1>Полная база Funko 404</h1>
      <p class="hero-deck">Все скрытые 404-карточки в диапазоне SKU ${escHtml(rangeStr)} с расшифровкой по 10 базам EAN, номерами коробок, лимитками и официальными фото. Нажми на любую строку, чтобы открыть фото, EAN и ссылки.</p>
      <div class="hero-meta">
        <span>Актуальность: ${escHtml(updatedAtStr)}</span>
        <span>Расшифровано по EAN: ${eanDecodedCount}</span>
        <span>С датой ETA: ${etaCount}</span>
        <span>Вышли на сайт: ${wentLiveCount}</span>
      </div>
    </div>
    <div class="hero-num-wrap">
      <span class="hero-num">${active404}</span>
      <span class="hero-num-cap">активных 404 позиций</span>
    </div>
  </header>

  <div class="metrics-strip">
    <div class="metric-item">
      <span class="metric-val ch-val">${namedCount}</span>
      <span class="metric-lbl">С именем (Funko + 10 баз EAN)</span>
    </div>
    <div class="metric-item">
      <span class="metric-val gw-val">${photoCount}</span>
      <span class="metric-lbl">С официальными фото</span>
    </div>
    <div class="metric-item">
      <span class="metric-val le-val">${limitedCount}</span>
      <span class="metric-lbl">Limited Edition (${limitedNamedCount} с именем)</span>
    </div>
    <div class="metric-item">
      <span class="metric-val sp-val">${chaseCount} / ${glowCount} / ${flockedCount}</span>
      <span class="metric-lbl">Chase / Glow / Flocked</span>
    </div>
  </div>

  <section class="controls-sticky">
    <div class="controls-inner">
      <div class="search-row">
        <div class="search-wrap">
          <input type="search" id="searchInput" class="search-input" placeholder="Поиск: имя, SKU, серия, #коробка, EAN..." />
          <button type="button" id="searchClear" class="search-clear" aria-label="Очистить поиск">×</button>
        </div>
        <button type="button" id="filterToggle" class="filter-toggle-btn">Фильтры <span id="filterDot" class="filter-dot" style="display:none">0</span></button>
      </div>
      <div class="pill-strip" id="filterTabs">
        <button type="button" class="pill${initialTab === "all" ? " active" : ""}" data-tab="all">Все 404 <span class="pill-cnt">${active404}</span></button>
        <button type="button" class="pill${initialTab === "named" ? " active" : ""}" data-tab="named">С именем <span class="pill-cnt">${namedCount}</span></button>
        <button type="button" class="pill${initialTab === "photos" ? " active" : ""}" data-tab="photos">С фото <span class="pill-cnt">${photoCount}</span></button>
        <button type="button" class="pill${initialTab === "limited" ? " active" : ""}" data-tab="limited">Limited Edition <span class="pill-cnt">${limitedCount}</span></button>
        <button type="button" class="pill${initialTab === "chase" ? " active" : ""}" data-tab="chase">Chase <span class="pill-cnt">${chaseCount}</span></button>
        <button type="button" class="pill${initialTab === "glow" ? " active" : ""}" data-tab="glow">Glow <span class="pill-cnt">${glowCount}</span></button>
        <button type="button" class="pill${initialTab === "flocked" ? " active" : ""}" data-tab="flocked">Flocked <span class="pill-cnt">${flockedCount}</span></button>
        <button type="button" class="pill${initialTab === "eta" ? " active" : ""}" data-tab="eta">С датой ETA <span class="pill-cnt">${etaCount}</span></button>
        <button type="button" class="pill${initialTab === "unnamed" ? " active" : ""}" data-tab="unnamed">Без имени <span class="pill-cnt">${unnamedCount}</span></button>
        <button type="button" class="pill${initialTab === "live" ? " active" : ""}" data-tab="live">Вышли на сайт <span class="pill-cnt">${wentLiveCount}</span></button>
      </div>
      <div class="extra-filters" id="extraFilters">
        <select id="seriesSelect" class="flt-select" aria-label="Фильтр по серии"></select>
        <select id="sourceSelect" class="flt-select" aria-label="Фильтр по источнику"></select>
        <select id="sortSelect" class="flt-select" aria-label="Вид и сортировка">
          <option value="grouped">По сериям (как каталог)</option>
          <option value="photos">Сначала с фото, затем с именем</option>
          <option value="sku_desc">Новые SKU сверху (убывание)</option>
          <option value="sku_asc">Старые SKU сверху (возрастание)</option>
          <option value="box_asc">По номеру коробки (#)</option>
          <option value="eta_asc">По дате релиза / ETA</option>
        </select>
        <button type="button" id="resetFilters" class="reset-btn">Сбросить</button>
      </div>
      <div class="status-bar">
        <span id="shownInfo">Загрузка базы...</span>
        <span>${limitedRows.length > 0 ? `<a href="#sec-le" class="jump-link">К Limited Edition (${limitedRows.length})</a> · ` : ""}<a href="#catalog" class="jump-link">К каталогу</a></span>
      </div>
    </div>
  </section>

  <div class="legend-bar">
    <span>Формат строки: <code>#номер</code> <strong>Название</strong> · особенности · <code>SKU</code> (нажми на строку для деталей и фото)</span>
    <span><code>б/н</code> — номер коробки ещё не присвоен</span>
  </div>

  ${
    chartBars.length > 0
      ? `<details class="chart-box" id="chartDetails">
          <summary class="chart-summary">
            <span>Источники расшифровки и ключевые группы</span>
            <span class="chart-summary-hint">нажми на полосу для фильтра</span>
          </summary>
          <div class="bar-chart" id="barChart">${chartHtml}</div>
        </details>`
      : ""
  }

  ${
    limitedRows.length > 0
      ? `<section id="sec-le" class="full-bleed le-band">
          <div class="le-inner">
            <details open id="leDetails">
              <summary class="chart-summary">
                <div class="le-head-row">
                  <h2>Limited Edition — ${limitedRows.length} позиций</h2>
                </div>
                <span class="chart-summary-hint">${limitedNamedCount} с именем</span>
              </summary>
              <div class="le-controls">
                <button type="button" class="le-btn active" id="leNamedBtn">Только с именем (${limitedNamedCount})</button>
                <button type="button" class="le-btn" id="leAllBtn">Все лимитки (${limitedRows.length})</button>
              </div>
              <div class="table-wrap">
                <table class="le-table hide-unnamed" id="leTable">
                  <thead>
                    <tr>
                      <th>Квартал</th>
                      <th>Коробка</th>
                      <th>Фигурка</th>
                      <th>Тир</th>
                      <th>Особенности</th>
                      <th>SKU</th>
                    </tr>
                  </thead>
                  <tbody>${leTableRowsHtml}</tbody>
                </table>
              </div>
            </details>
          </div>
        </section>`
      : ""
  }

  <section id="catalog" class="catalog-sec">
    <div class="sec-head-row">
      <h2 id="catalogTitle">Каталог 404</h2>
      <span class="sec-total" id="catalogTotal"></span>
    </div>
    <div class="series-grid" id="catalogGrid"></div>
    <div class="empty-filter" id="emptyFilter">По выбранным фильтрам ничего не найдено. Попробуй сбросить фильтры.</div>
    <div class="pager" id="pager" style="display:none">
      <button type="button" id="loadMoreBtn" class="pager-btn">Показать ещё</button>
      <button type="button" id="showAllBtn" class="pager-btn sec">Показать все</button>
    </div>
  </section>
</div>

<div class="lightbox" id="lightbox" role="dialog" aria-modal="true">
  <img id="lbImg" src="" alt="" />
  <div class="lb-bar">
    <span id="lbCap"></span>
    <a id="lbOpen" href="#" target="_blank" rel="noopener" class="lb-btn">Оригинал</a>
    <button type="button" id="lbClose" class="lb-btn">Закрыть</button>
  </div>
</div>

<script>
(function() {
  var PAYLOAD = ${safeJsonForScript(payload)};
  var S = PAYLOAD.S;
  var R = PAYLOAD.R;
  var D = PAYLOAD.D;
  var FUNKO_JSON = "${FUNKO_JSON_BASE}";

  var searchInput = document.getElementById("searchInput");
  var searchClear = document.getElementById("searchClear");
  var seriesSelect = document.getElementById("seriesSelect");
  var sourceSelect = document.getElementById("sourceSelect");
  var sortSelect = document.getElementById("sortSelect");
  var filterToggle = document.getElementById("filterToggle");
  var extraFilters = document.getElementById("extraFilters");
  var filterDot = document.getElementById("filterDot");
  var resetBtn = document.getElementById("resetFilters");
  var shownInfo = document.getElementById("shownInfo");
  var catalogTitle = document.getElementById("catalogTitle");
  var catalogTotal = document.getElementById("catalogTotal");
  var catalogGrid = document.getElementById("catalogGrid");
  var emptyFilter = document.getElementById("emptyFilter");
  var pager = document.getElementById("pager");
  var loadMoreBtn = document.getElementById("loadMoreBtn");
  var showAllBtn = document.getElementById("showAllBtn");
  var lightbox = document.getElementById("lightbox");
  var lbImg = document.getElementById("lbImg");
  var lbCap = document.getElementById("lbCap");
  var lbOpen = document.getElementById("lbOpen");

  var activeTab = PAYLOAD.initTab || "all";
  var pageLimit = 120;
  var lastMatched = [];
  var openSku = 0;

  // Precompute EAN13 & fast lowercase search index per item
  function calcEan13(sku) {
    var s = String(sku || "");
    var base = "";
    if (/^\\d{5}$/.test(s)) base = "889698" + s;
    else if (/^1\\d{5}$/.test(s)) base = "199014" + s.slice(1);
    else return "";
    var odd = 0, even = 0;
    for (var i = 0; i < base.length; i++) {
      if (i % 2 === 0) odd += Number(base[i]);
      else even += Number(base[i]);
    }
    return "0" + base + ((10 - ((odd * 3 + even) % 10)) % 10);
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function thumbUrl(u, sz) {
    if (!u) return "";
    return u.indexOf("funko.com/dw/image") !== -1 ? u + "?sw=" + sz + "&sh=" + sz : u;
  }

  function detectKindLabel(title) {
    if (!title) return "";
    if (/bitty\\s+pop/i.test(title)) return "Bitty POP";
    if (/pop!?\\s+premium/i.test(title)) return "POP Premium";
    if (/pop!?\\s+deluxe/i.test(title)) return "POP Deluxe";
    if (/pop!?\\s+moment/i.test(title)) return "POP Moment";
    if (/pop!?\\s+ride/i.test(title)) return "POP Ride";
    if (/pop!?\\s+nook/i.test(title)) return "POP Nooks";
    if (/pop!?\\s+cover/i.test(title)) return "POP Cover";
    if (/pop!?\\s+super|super\\s+pop/i.test(title)) return "POP Super";
    if (/pop!?\\s+jumbo|jumbo\\s+pop/i.test(title)) return "POP Jumbo";
    if (/keychain/i.test(title)) return "Keychain";
    return "";
  }

  // Build series & source dropdowns from data
  var serCounts = new Array(S.length);
  var serNamed = new Array(S.length);
  for (var i = 0; i < S.length; i++) { serCounts[i] = 0; serNamed[i] = 0; }
  var srcCounts = new Array(R.length);
  for (var i = 0; i < R.length; i++) srcCounts[i] = 0;

  var SEARCH = new Array(D.length);
  var BY_SKU = new Map();
  for (var i = 0; i < D.length; i++) {
    var row = D[i];
    BY_SKU.set(row[0], row);
    var fl = row[7];
    var m = row[8] || null;
    if (!(fl & 64)) {
      serCounts[row[5]]++;
      if (fl & 2) serNamed[row[5]]++;
      if (m && m.sr) {
        for (var j = 0; j < m.sr.length; j++) srcCounts[m.sr[j]]++;
      }
    }
    var ean = calcEan13(row[0]);
    var parts = [row[0], "fu" + row[0], "fk" + row[0], ean, row[2] ? "#" + row[2] : "", row[3], row[4], S[row[5]]];
    if (m) {
      if (m.lc) parts.push(m.lc);
      if (m.ex) parts.push(m.ex);
      if (m.ly) parts.push(m.ly);
      if (m.sf) parts.push(m.sf);
      if (m.et) parts.push(m.et);
      if (m.sr) {
        for (var j = 0; j < m.sr.length; j++) parts.push(R[m.sr[j]]);
      }
    }
    SEARCH[i] = parts.join(" ").toLowerCase();
  }

  // Populate series dropdown (named-rich series first, Без серии last)
  var serIndices = [];
  for (var i = 0; i < S.length; i++) {
    if (serCounts[i] > 0) serIndices.push(i);
  }
  serIndices.sort(function(a, b) {
    if (S[a] === "Без серии") return 1;
    if (S[b] === "Без серии") return -1;
    if (serNamed[b] !== serNamed[a]) return serNamed[b] - serNamed[a];
    return serCounts[b] - serCounts[a] || S[a].localeCompare(S[b]);
  });
  var serHtml = '<option value="">Все серии (' + serIndices.length + ')</option>';
  for (var i = 0; i < serIndices.length; i++) {
    var si = serIndices[i];
    serHtml += '<option value="' + si + '">' + esc(S[si]) + ' (' + serCounts[si] + (serNamed[si] ? ', имён: ' + serNamed[si] : '') + ')</option>';
  }
  seriesSelect.innerHTML = serHtml;

  // Populate source dropdown
  var srcIndices = [];
  for (var i = 0; i < R.length; i++) {
    if (srcCounts[i] > 0) srcIndices.push(i);
  }
  srcIndices.sort(function(a, b) { return srcCounts[b] - srcCounts[a]; });
  var srcHtml = '<option value="">Все источники (' + srcIndices.length + ')</option>';
  for (var i = 0; i < srcIndices.length; i++) {
    var ri = srcIndices[i];
    srcHtml += '<option value="' + ri + '">' + esc(R[ri]) + ' (' + srcCounts[ri] + ')</option>';
  }
  sourceSelect.innerHTML = srcHtml;

  var TAB_TITLES = {
    all: "Каталог всех 404 позиций",
    named: "Позиции с раскрытым именем",
    photos: "Позиции с официальными фото Funko",
    limited: "Limited Edition (404)",
    chase: "Позиции с Chase",
    glow: "Glow in the Dark",
    flocked: "Flocked",
    eta: "Позиции с датой релиза / ETA",
    unnamed: "Скрытые 404 без имени",
    live: "Вышли на сайт Funko"
  };

  function matchesTab(fl) {
    var isLive = (fl & 64) !== 0;
    if (activeTab === "live") return isLive;
    if (isLive) return false;
    if (activeTab === "all") return true;
    if (activeTab === "named") return (fl & 2) !== 0;
    if (activeTab === "photos") return (fl & 1) !== 0;
    if (activeTab === "limited") return (fl & 4) !== 0;
    if (activeTab === "chase") return (fl & 8) !== 0;
    if (activeTab === "glow") return (fl & 16) !== 0;
    if (activeTab === "flocked") return (fl & 32) !== 0;
    if (activeTab === "eta") return (fl & 128) !== 0;
    if (activeTab === "unnamed") return (fl & 2) === 0;
    return true;
  }

  function renderDrawerHtml(row) {
    var sku = row[0];
    var box = row[2];
    var name = row[3];
    var eanName = row[4];
    var ser = S[row[5]];
    var price = row[6];
    var fl = row[7];
    var m = row[8] || {};
    var ean13 = calcEan13(sku);
    var pdp = m.pl || ("https://funko.com/" + sku + ".html");
    var imgs = Array.isArray(m.im) ? m.im : [];

    var html = '<div class="detail-drawer" data-drawer-sku="' + sku + '">';
    if (imgs.length > 0) {
      html += '<div class="drawer-photos">';
      for (var i = 0; i < imgs.length; i++) {
        html += '<button type="button" class="drawer-photo-btn" data-lb-src="' + esc(imgs[i]) + '" data-lb-cap="' + esc(name || eanName || ("SKU " + sku)) + '"><img src="' + esc(thumbUrl(imgs[i], 240)) + '" alt="Фото ' + (i + 1) + '" loading="lazy" /></button>';
      }
      html += '</div>';
    }

    html += '<div class="drawer-grid">';
    html += '<div class="dg-item"><span>SKU / Коды</span><strong>' + sku + ' · FU' + sku + '</strong></div>';
    if (ean13) html += '<div class="dg-item"><span>EAN-13</span><strong>' + esc(ean13) + '</strong></div>';
    if (box) html += '<div class="dg-item"><span>Коробка</span><strong>#' + esc(box) + '</strong></div>';
    if (price) html += '<div class="dg-item"><span>Цена Funko</span><strong>' + esc(price) + '</strong></div>';
    html += '<div class="dg-item"><span>Серия</span><strong class="txt">' + esc(ser) + (m.lc ? ' (' + esc(m.lc) + ')' : '') + '</strong></div>';
    if (name && eanName && name.toLowerCase() !== eanName.toLowerCase()) {
      html += '<div class="dg-item"><span>Имя из EAN</span><strong class="txt">' + esc(eanName) + '</strong></div>';
    }
    if (m.ex) html += '<div class="dg-item"><span>Эксклюзив</span><strong class="txt">' + esc(m.ex) + '</strong></div>';
    if ((fl & 4) || m.ly || m.pc) {
      var limTxt = [m.ly || "Limited Edition", m.pc ? Number(m.pc).toLocaleString("ru-RU") + " шт." : ""].filter(Boolean).join(" · ");
      html += '<div class="dg-item"><span>Лимитка</span><strong class="txt">' + esc(limTxt) + '</strong></div>';
    }
    if (m.et) html += '<div class="dg-item"><span>Релиз / ETA</span><strong>' + esc(m.et) + '</strong></div>';
    if (m.sf || m.fh) html += '<div class="dg-item"><span>Особенности</span><strong class="txt">' + esc([m.sf, m.fh].filter(Boolean).join(", ")) + '</strong></div>';
    if (m.sr && m.sr.length) {
      var sNames = [];
      for (var i = 0; i < m.sr.length; i++) sNames.push(R[m.sr[i]]);
      html += '<div class="dg-item"><span>Источники</span><strong class="txt">' + esc(sNames.join(", ")) + '</strong></div>';
    }
    html += '</div>';

    html += '<div class="drawer-links">';
    html += '<a href="' + esc(pdp) + '" target="_blank" rel="noopener" class="drawer-link">' + ((fl & 64) ? 'Открыть на Funko.com' : 'Страница 404') + '</a>';
    html += '<a href="' + FUNKO_JSON + sku + '" target="_blank" rel="noopener" class="drawer-link">JSON Funko</a>';
    if (Array.isArray(m.el)) {
      for (var i = 0; i < m.el.length; i++) {
        html += '<a href="' + esc(m.el[i][1]) + '" target="_blank" rel="noopener" class="drawer-link">' + esc(m.el[i][0]) + '</a>';
      }
    }
    html += '</div></div>';
    return html;
  }

  function renderRowHtml(row, showSeriesInline) {
    var sku = row[0];
    var box = row[2];
    var name = row[3];
    var eanName = row[4];
    var ser = S[row[5]];
    var price = row[6];
    var fl = row[7];
    var m = row[8] || null;
    var title = name || eanName;
    var imgs = m && Array.isArray(m.im) ? m.im : [];
    var hasThumb = imgs.length > 0;
    var kindLbl = detectKindLabel(title);

    var tags = [];
    if (hasThumb) tags.push('<span class="tag tag-photo">Фото (' + imgs.length + ')</span>');
    if (fl & 64) tags.push('<span class="tag tag-live">На сайте</span>');
    if (fl & 4) tags.push('<span class="tag tag-le">Limited</span>');
    if (fl & 8) tags.push('<span class="tag tag-chase">Chase</span>');
    if (fl & 16) tags.push('<span class="tag tag-glow">Glow</span>');
    if (fl & 32) tags.push('<span class="tag tag-spec">Flocked</span>');
    if (m && m.ex) tags.push('<span class="tag tag-spec">' + esc(m.ex) + '</span>');
    if (m && m.et) tags.push('<span class="tag tag-mute">ETA ' + esc(m.et) + '</span>');
    if (price) tags.push('<span class="tag tag-mute">' + esc(price) + '</span>');
    if (!name && eanName && m && m.sr && m.sr.length) {
      tags.push('<span class="tag tag-cobalt">' + esc(R[m.sr[0]]) + (m.sr.length > 1 ? ' +' + (m.sr.length - 1) : '') + '</span>');
    }

    var boxHtml = box ? '<span class="item-box">#' + esc(box) + '</span>' : '<span class="item-box muted-num">б/н</span>';
    var titleHtml = title
      ? '<strong>' + esc(title) + '</strong>' + (kindLbl ? ' <span class="item-kind">' + esc(kindLbl) + '</span>' : '')
      : '<span class="unnamed-lbl">Скрытая 404 (имя не раскрыто)</span>';
    var serSub = showSeriesInline ? '<span class="row-series-sub">' + esc(ser) + '</span>' : '';

    var html = '<li class="leak-item" data-sku="' + sku + '">';
    html += '<div class="leak-row' + (hasThumb ? ' has-thumb' : '') + '" data-toggle-sku="' + sku + '">';
    if (hasThumb) {
      html += '<img class="row-thumb" src="' + esc(thumbUrl(imgs[0], 110)) + '" alt="" loading="lazy" />';
    }
    html += boxHtml;
    html += '<span class="item-main">' + titleHtml + (tags.length ? ' ' + tags.join(' ') : '') + serSub + '</span>';
    html += '<span class="item-sku">' + sku + '</span>';
    html += '</div>';
    if (openSku === sku) html += renderDrawerHtml(row);
    html += '</li>';
    return html;
  }

  function updateExtraBadge() {
    var n = 0;
    if (seriesSelect.value !== "") n++;
    if (sourceSelect.value !== "") n++;
    if (sortSelect.value !== "grouped") n++;
    filterDot.textContent = String(n);
    filterDot.style.display = n > 0 ? "inline-flex" : "none";
    filterToggle.classList.toggle("has-active", n > 0);
  }

  function computeAndRender(resetLimit) {
    if (resetLimit) pageLimit = 120;
    var q = (searchInput.value || "").trim().toLowerCase();
    var serVal = seriesSelect.value === "" ? -1 : Number(seriesSelect.value);
    var srcVal = sourceSelect.value === "" ? -1 : Number(sourceSelect.value);
    var sortMode = sortSelect.value;

    searchClear.classList.toggle("show", q.length > 0);
    updateExtraBadge();

    var matched = [];
    for (var i = 0; i < D.length; i++) {
      var row = D[i];
      if (!matchesTab(row[7])) continue;
      if (serVal !== -1 && row[5] !== serVal) continue;
      if (srcVal !== -1) {
        var m = row[8];
        if (!m || !m.sr || m.sr.indexOf(srcVal) === -1) continue;
      }
      if (q && SEARCH[i].indexOf(q) === -1) continue;
      matched.push(row);
    }

    lastMatched = matched;
    catalogTitle.textContent = TAB_TITLES[activeTab] || "Каталог 404";
    catalogTotal.textContent = matched.length + " шт.";

    if (matched.length === 0) {
      catalogGrid.innerHTML = "";
      emptyFilter.style.display = "block";
      pager.style.display = "none";
      shownInfo.innerHTML = "Найдено: <strong>0</strong> из <strong>" + D.length + "</strong>";
      return;
    }
    emptyFilter.style.display = "none";

    var shownCount = 0;
    if (sortMode === "grouped") {
      catalogGrid.className = "series-grid";
      var groupsMap = new Map();
      for (var i = 0; i < matched.length; i++) {
        var row = matched[i];
        var si = row[5];
        var g = groupsMap.get(si);
        if (!g) {
          g = { si: si, name: S[si], photos: 0, named: 0, items: [] };
          groupsMap.set(si, g);
        }
        if (row[7] & 1) g.photos++;
        if (row[7] & 2) g.named++;
        g.items.push(row);
      }
      var groups = Array.from(groupsMap.values());
      groups.sort(function(a, b) {
        if (a.name === "Без серии") return 1;
        if (b.name === "Без серии") return -1;
        if (b.photos !== a.photos) return b.photos - a.photos;
        if (b.named !== a.named) return b.named - a.named;
        return b.items.length - a.items.length || a.name.localeCompare(b.name);
      });

      var out = [];
      for (var gi = 0; gi < groups.length; gi++) {
        if (shownCount >= pageLimit) break;
        var g = groups[gi];
        g.items.sort(function(a, b) {
          var pa = a[7] & 1 ? 1 : 0, pb = b[7] & 1 ? 1 : 0;
          if (pb !== pa) return pb - pa;
          var na = a[7] & 2 ? 1 : 0, nb = b[7] & 2 ? 1 : 0;
          if (nb !== na) return nb - na;
          var ba = Number(a[2]) || 999999, bb = Number(b[2]) || 999999;
          if (ba !== bb) return ba - bb;
          return b[0] - a[0];
        });
        var take = Math.min(g.items.length, Math.max(12, pageLimit - shownCount));
        var rowsHtml = [];
        for (var j = 0; j < take; j++) rowsHtml.push(renderRowHtml(g.items[j], false));
        shownCount += take;
        var extraInGrp = g.items.length - take;
        out.push(
          '<div class="series-group">' +
            '<div class="series-head"><h3>' + esc(g.name) + '</h3><span class="series-cnt">' + g.items.length + '</span></div>' +
            '<ul class="leak-list">' + rowsHtml.join("") + '</ul>' +
            (extraInGrp > 0 ? '<div style="padding-top:6px;font-size:12px;color:var(--mute);">...и ещё ' + extraInGrp + ' в этой серии (выбери серию в фильтре или нажми «Показать ещё»)</div>' : '') +
          '</div>'
        );
      }
      catalogGrid.innerHTML = out.join("");
    } else {
      catalogGrid.className = "series-grid flat-mode";
      var sorted = matched.slice();
      sorted.sort(function(a, b) {
        if (sortMode === "sku_desc") return b[0] - a[0];
        if (sortMode === "sku_asc") return a[0] - b[0];
        if (sortMode === "box_asc") {
          var ba = Number(a[2]) || 999999, bb = Number(b[2]) || 999999;
          if (ba !== bb) return ba - bb;
          return b[0] - a[0];
        }
        if (sortMode === "eta_asc") {
          var ea = (a[8] && a[8].et) || "9999-99-99";
          var eb = (b[8] && b[8].et) || "9999-99-99";
          if (ea !== eb) return ea.localeCompare(eb);
          return b[0] - a[0];
        }
        // photos mode: photos -> named -> sku desc
        var pa = a[7] & 1 ? 1 : 0, pb = b[7] & 1 ? 1 : 0;
        if (pb !== pa) return pb - pa;
        var na = a[7] & 2 ? 1 : 0, nb = b[7] & 2 ? 1 : 0;
        if (nb !== na) return nb - na;
        return b[0] - a[0];
      });
      var take = Math.min(sorted.length, pageLimit);
      var rowsHtml = [];
      for (var i = 0; i < take; i++) rowsHtml.push(renderRowHtml(sorted[i], true));
      shownCount = take;
      catalogGrid.innerHTML = '<div class="series-group" style="border-top:none;padding-top:0;"><ul class="leak-list">' + rowsHtml.join("") + '</ul></div>';
    }

    var remaining = matched.length - shownCount;
    shownInfo.innerHTML = "Показано: <strong>" + shownCount + "</strong> из <strong>" + matched.length + "</strong>";
    if (remaining > 0) {
      pager.style.display = "flex";
      loadMoreBtn.textContent = "Показать ещё (+150, осталось " + remaining + ")";
      showAllBtn.style.display = remaining <= 1200 ? "inline-block" : "none";
      showAllBtn.textContent = "Показать все (" + matched.length + ")";
    } else {
      pager.style.display = "none";
    }
  }

  function setTab(tabName) {
    activeTab = tabName;
    var btns = document.querySelectorAll("#filterTabs .pill");
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle("active", btns[i].getAttribute("data-tab") === tabName);
    }
  }

  document.getElementById("filterTabs").addEventListener("click", function(e) {
    var btn = e.target.closest(".pill");
    if (!btn) return;
    setTab(btn.getAttribute("data-tab") || "all");
    openSku = 0;
    computeAndRender(true);
  });

  var searchTimer = null;
  searchInput.addEventListener("input", function() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function() { computeAndRender(true); }, 110);
  });
  searchClear.addEventListener("click", function() {
    searchInput.value = "";
    computeAndRender(true);
    searchInput.focus();
  });
  seriesSelect.addEventListener("change", function() { computeAndRender(true); });
  sourceSelect.addEventListener("change", function() { computeAndRender(true); });
  sortSelect.addEventListener("change", function() { computeAndRender(true); });
  filterToggle.addEventListener("click", function() { extraFilters.classList.toggle("open"); });

  resetBtn.addEventListener("click", function() {
    searchInput.value = "";
    seriesSelect.value = "";
    sourceSelect.value = "";
    sortSelect.value = "grouped";
    openSku = 0;
    setTab("all");
    computeAndRender(true);
  });

  loadMoreBtn.addEventListener("click", function() {
    pageLimit += 150;
    computeAndRender(false);
  });
  showAllBtn.addEventListener("click", function() {
    pageLimit = lastMatched.length + 100;
    computeAndRender(false);
  });

  // Row expand/collapse & photo lightbox
  catalogGrid.addEventListener("click", function(e) {
    var lbBtn = e.target.closest("[data-lb-src]");
    if (lbBtn) {
      e.preventDefault();
      var src = lbBtn.getAttribute("data-lb-src");
      lbImg.src = src;
      lbCap.textContent = lbBtn.getAttribute("data-lb-cap") || "";
      lbOpen.href = src;
      lightbox.classList.add("open");
      return;
    }
    var rowEl = e.target.closest("[data-toggle-sku]");
    if (!rowEl) return;
    var sku = Number(rowEl.getAttribute("data-toggle-sku"));
    var li = rowEl.closest(".leak-item");
    if (!li) return;
    var existingDrawer = li.querySelector(".detail-drawer");
    if (existingDrawer) {
      existingDrawer.remove();
      openSku = 0;
      return;
    }
    var prev = catalogGrid.querySelector(".detail-drawer");
    if (prev) prev.remove();
    var item = BY_SKU.get(sku);
    if (item) {
      openSku = sku;
      li.insertAdjacentHTML("beforeend", renderDrawerHtml(item));
    }
  });

  // Interactive distribution chart click-to-filter
  var barChart = document.getElementById("barChart");
  if (barChart) {
    barChart.addEventListener("click", function(e) {
      var item = e.target.closest(".bar-item");
      if (!item) return;
      var t = item.getAttribute("data-chart-type");
      var v = item.getAttribute("data-chart-val");
      searchInput.value = "";
      seriesSelect.value = "";
      sourceSelect.value = "";
      if (t === "source") {
        var rIdx = R.indexOf(v);
        setTab("all");
        if (rIdx >= 0) sourceSelect.value = String(rIdx);
      } else if (t === "tab") {
        setTab(v);
      }
      computeAndRender(true);
      document.getElementById("catalog").scrollIntoView({ behavior: "smooth" });
    });
  }

  // Limited Edition band toggle & jump-to-SKU
  var leTable = document.getElementById("leTable");
  var leNamedBtn = document.getElementById("leNamedBtn");
  var leAllBtn = document.getElementById("leAllBtn");
  if (leTable && leNamedBtn && leAllBtn) {
    leNamedBtn.addEventListener("click", function() {
      leTable.classList.add("hide-unnamed");
      leNamedBtn.classList.add("active");
      leAllBtn.classList.remove("active");
    });
    leAllBtn.addEventListener("click", function() {
      leTable.classList.remove("hide-unnamed");
      leAllBtn.classList.add("active");
      leNamedBtn.classList.remove("active");
    });
    leTable.addEventListener("click", function(e) {
      var tr = e.target.closest("[data-jump-sku]");
      if (!tr) return;
      e.preventDefault();
      var sku = Number(tr.getAttribute("data-jump-sku"));
      setTab("all");
      seriesSelect.value = "";
      sourceSelect.value = "";
      searchInput.value = String(sku);
      openSku = sku;
      computeAndRender(true);
      document.getElementById("catalog").scrollIntoView({ behavior: "smooth" });
    });
  }

  document.getElementById("lbClose").addEventListener("click", function() { lightbox.classList.remove("open"); });
  lightbox.addEventListener("click", function(e) {
    if (e.target === lightbox) lightbox.classList.remove("open");
  });
  document.addEventListener("keydown", function(e) {
    if (e.key === "Escape") lightbox.classList.remove("open");
  });

  // Initial render (sync pill highlight with initTab)
  setTab(activeTab);
  computeAndRender(true);
})();
</script>
</body>
</html>`;

  const filename = `Funko_Full_DB_${formatKztFilenameStamp()}.html`;
  const counts = {
    active404,
    wentLive: wentLiveCount,
    totalInFile: rows.length,
    named: namedCount,
    photos: photoCount,
    eanDecoded: eanDecodedCount,
    limited: limitedCount,
    limitedNamed: limitedNamedCount,
    chase: chaseCount,
    glow: glowCount,
    flocked: flockedCount,
    eta: etaCount,
    unnamed: unnamedCount
  };

  const captionLines = [
    "<b>ПОЛНАЯ БАЗА FUNKO 404</b>",
    `Актуальность: <b>${escHtml(updatedAtStr)}</b>`,
    `Активных 404 в файле: <b>${active404}</b> (диапазон ${escHtml(rangeStr)} · вышли на сайт: ${wentLiveCount})`,
    `• С именем: <b>${namedCount}</b> (по 10 базам EAN: ${eanDecodedCount}) · С фото: <b>${photoCount}</b>`,
    `• Лимитки (LE): <b>${limitedCount}</b> (${limitedNamedCount} с именем) · С датой ETA: <b>${etaCount}</b>`,
    `• Chase: <b>${chaseCount}</b> · Glow: <b>${glowCount}</b> · Flocked: <b>${flockedCount}</b>`,
    "",
    "<i>Открой прикреплённый HTML-файл на телефоне или ПК: внутри вся база с фильтрами по сериям, источникам, фото, лимиткам и поиском по SKU/EAN.</i>"
  ];

  return {
    hasItems: rows.length > 0,
    filename,
    html,
    captionHtml: captionLines.join("\n"),
    counts
  };
}



// ===================== CLI ENTRYPOINT (GitHub Actions / Local Export) =====================
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const dataDir = process.env.DATA_DIR || path.join(path.dirname(__filename), "data");
  const stateGzPath = path.join(dataDir, "state.json.gz");
  const outGzPath = path.join(dataDir, "full-db.html.gz");
  const outMetaPath = path.join(dataDir, "full-db-meta.json");

  if (!fs.existsSync(stateGzPath)) {
    console.error("[FULL-DB] state.json.gz not found at " + stateGzPath);
    process.exit(1);
  }

  const stateData = JSON.parse(zlib.gunzipSync(fs.readFileSync(stateGzPath)).toString("utf8"));
  const pkg = buildFullDbHtmlPackage(stateData, { initialTab: "all" });
  if (!pkg.hasItems) {
    console.log("[FULL-DB] No active 404 items; skipping snapshot.");
    process.exit(0);
  }

  const gzBuf = zlib.gzipSync(Buffer.from(pkg.html, "utf8"), { level: 9 });
  fs.writeFileSync(outGzPath, gzBuf);
  fs.writeFileSync(
    outMetaPath,
    JSON.stringify(
      {
        updatedAt: stateData.updatedAt || new Date().toISOString(),
        builtAt: new Date().toISOString(),
        filename: pkg.filename,
        htmlBytes: Buffer.byteLength(pkg.html, "utf8"),
        gzBytes: gzBuf.length,
        counts: pkg.counts,
        captionHtml: pkg.captionHtml
      },
      null,
      2
    )
  );

  // Optional uncompressed local copy via --out <file.html>
  const outArgIdx = process.argv.indexOf("--out");
  if (outArgIdx >= 0 && process.argv[outArgIdx + 1]) {
    fs.writeFileSync(process.argv[outArgIdx + 1], pkg.html, "utf8");
  }

  console.log(
    `[FULL-DB] Built ${outGzPath} (${(gzBuf.length / 1024).toFixed(1)} KB gz / ${(Buffer.byteLength(pkg.html, "utf8") / 1024).toFixed(1)} KB html) | active404=${pkg.counts.active404}, named=${pkg.counts.named}, photos=${pkg.counts.photos}, limited=${pkg.counts.limited}`
  );
}
