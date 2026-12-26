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

/**
 * Natural alphabetical comparison for Funko series names:
 * - Letters (A-Z, А-Я) come FIRST in natural A-Z order (so S2 < S10)
 * - Leading digits/symbols (e.g. "2027 Q2 Limited Edition") come after Z
 * - "Без серии" always goes last
 */
function compareSeriesAlpha(a, b) {
  const sa = String(a || "").trim();
  const sb = String(b || "").trim();
  if (sa === sb) return 0;
  if (!sa || sa === "Без серии") return 1;
  if (!sb || sb === "Без серии") return -1;
  const aIsAlpha = /^[A-Za-zА-Яа-яЁё]/.test(sa);
  const bIsAlpha = /^[A-Za-zА-Яа-яЁё]/.test(sb);
  if (aIsAlpha !== bIsAlpha) return aIsAlpha ? -1 : 1;
  return sa.localeCompare(sb, "en", { numeric: true, sensitivity: "base" });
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


// ===================== SHARED CLASSIFICATION & EDITORIAL THEME (LIGHT + DARK) =====================
const EVENT_META = {
  new_photo_leak: { priority: 100, cat: "photos", badge: "НОВЫЙ СЛИВ С ФОТО", cls: "b-photo" },
  got_photos: { priority: 95, cat: "photos", badge: "ДОБАВЛЕНЫ ФОТО", cls: "b-photo" },
  eu_buyable: { priority: 99, cat: "live", badge: "МОЖНО КУПИТЬ В ЕВРОПЕ", cls: "b-live" },
  eu_live: { priority: 97, cat: "live", badge: "СТРАНИЦА ОТКРЫТА В ЕВРОПЕ", cls: "b-live" },
  eu_drop: { priority: 96, cat: "live", badge: "СТАРТ ПРОДАЖ В ЕВРОПЕ", cls: "b-live" },
  eu_update: { priority: 74, cat: "fields", badge: "ДАННЫЕ ИЗ ЕВРОПЫ", cls: "b-field" },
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
  return /limited edition|\b(?:grail|legendary|royalty|mythic|ultimate|supreme|elite|ultra|whsl|dtc)\s+le\b/i.test(hay);
}

function detectLimitedTier(rec) {
  const hay = `${rec.name || ""} ${rec.eanName || ""} ${rec.series || ""} ${rec.loyaltyExclusiveFlag || ""}`;
  const pcs =
    typeof rec.loyaltyExclusivePieceCount === "number" && rec.loyaltyExclusivePieceCount > 0
      ? ` · ${Number(rec.loyaltyExclusivePieceCount).toLocaleString("ru-RU")} шт.`
      : "";
  if (/\bgrail\s+le\b|\bgrail\b/i.test(hay)) return { label: `Grail LE${pcs}`, cls: "tier-ultra" };
  if (/\blegendary\s+le\b|\blegendary\b/i.test(hay)) return { label: `Legendary LE${pcs}`, cls: "tier-ultra" };
  if (/\bmythic\s+le\b|\bmythic\b/i.test(hay)) return { label: `Mythic LE${pcs}`, cls: "tier-ultra" };
  if (/\bultra\s+le\b|\bultra\b/i.test(hay)) return { label: `Ultra LE${pcs}`, cls: "tier-ultra" };
  if (/\belite\s+le\b|\belite\b/i.test(hay)) return { label: `Elite LE${pcs}`, cls: "tier-elite" };
  if (/\bsupreme\s+le\b|\bsupreme\b/i.test(hay)) return { label: `Supreme LE${pcs}`, cls: "tier-supreme" };
  if (pcs) {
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
  if (/^reflex/i.test(s)) return "Reflexshop";
  if (/^coolshop/i.test(s)) return "Coolshop";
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

const THEME_INIT_SCRIPT = `<script>(function(){try{var t=localStorage.getItem("funko_html_theme");if(!t&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches)t="dark";if(t==="dark")document.documentElement.setAttribute("data-theme","dark");}catch(_){}})();</script>`;

const SHARED_EDITORIAL_CSS = `
:root {
  --pad-x: clamp(14px, 4vw, 56px);
  --canvas: #EEF2F6;
  --paper: #FFFFFF;
  --surface: #F8FAFC;
  --band: #E4EBF4;
  --glass: rgba(255, 255, 255, 0.94);
  --ink: #0F172A;
  --ink2: #334155;
  --mute: #64748B;
  --hair: #CBD5E1;
  --hair-soft: #E2E8F0;
  --card-border: #D5DEE9;
  --card-shadow: 0 1px 3px rgba(15, 23, 42, 0.06), 0 4px 12px rgba(15, 23, 42, 0.03);
  --card-shadow-hover: 0 4px 14px rgba(15, 23, 42, 0.09);
  --accent: #1D4ED8;
  --accent-text: #1E40AF;
  --accent-bg: #EFF6FF;
  --accent-border: #BFDBFE;
  --accent-2: #DC2626;
  --accent-2-text: #991B1B;
  --accent-2-bg: #FEF2F2;
  --accent-2-border: #FECACA;
  --glow-text: #047857;
  --glow-bg: #ECFDF5;
  --glow-border: #A7F3D0;
  --spec-text: #6D28D9;
  --spec-bg: #F5F3FF;
  --spec-border: #DDD6FE;
  --pill-active-bg: #0F172A;
  --pill-active-ink: #FFFFFF;
  --img-stage: #FFFFFF;
}
html[data-theme="dark"] {
  --canvas: #0B1120;
  --paper: #131C2E;
  --surface: #0F172A;
  --band: #162033;
  --glass: rgba(11, 17, 32, 0.94);
  --ink: #F1F5F9;
  --ink2: #CBD5E1;
  --mute: #94A3B8;
  --hair: #334155;
  --hair-soft: #1E293B;
  --card-border: #25344E;
  --card-shadow: 0 2px 8px rgba(0, 0, 0, 0.32);
  --card-shadow-hover: 0 6px 20px rgba(0, 0, 0, 0.45);
  --accent: #3B82F6;
  --accent-text: #93C5FD;
  --accent-bg: rgba(59, 130, 246, 0.16);
  --accent-border: rgba(59, 130, 246, 0.35);
  --accent-2: #EF4444;
  --accent-2-text: #FCA5A5;
  --accent-2-bg: rgba(239, 68, 68, 0.16);
  --accent-2-border: rgba(239, 68, 68, 0.35);
  --glow-text: #6EE7B7;
  --glow-bg: rgba(16, 185, 129, 0.16);
  --glow-border: rgba(16, 185, 129, 0.35);
  --spec-text: #C4B5FD;
  --spec-bg: rgba(139, 92, 246, 0.18);
  --spec-border: rgba(139, 92, 246, 0.38);
  --pill-active-bg: #3B82F6;
  --pill-active-ink: #FFFFFF;
  --img-stage: #FFFFFF;
}

*, *::before, *::after { box-sizing: border-box; }
html {
  scroll-behavior: smooth;
  background: var(--canvas);
  color: var(--ink);
  font-family: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 15px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
}
body {
  margin: 0;
  padding: 20px var(--pad-x) 84px;
  background: var(--canvas);
  color: var(--ink);
  overflow-x: clip;
  transition: background 0.18s ease, color 0.18s ease;
}
.page { max-width: 1040px; margin: 0 auto; }
h1 {
  font-family: 'Playfair Display', Georgia, serif;
  font-weight: 700;
  font-size: clamp(26px, 4.4vw, 48px);
  line-height: 1.08;
  letter-spacing: -0.02em;
  margin: 0 0 10px;
  color: var(--ink);
  text-wrap: pretty;
}
h2 {
  font-family: 'Playfair Display', Georgia, serif;
  font-weight: 700;
  font-size: clamp(20px, 2.8vw, 30px);
  line-height: 1.18;
  letter-spacing: -0.015em;
  margin: 0;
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

/* Hero Panel */
.hero-card {
  background: var(--paper);
  border: 1px solid var(--card-border);
  border-radius: 14px;
  padding: 22px 24px 18px;
  box-shadow: var(--card-shadow);
  margin-bottom: 14px;
}
.hero-top-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--hair-soft);
}
.hero-kicker {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--accent-text);
}
.theme-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border: 1px solid var(--hair);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 0.15s, background 0.15s;
}
.theme-btn:hover { border-color: var(--accent); color: var(--accent-text); }
.hero {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 14px 32px;
  align-items: end;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--hair-soft);
}
.hero-deck {
  font-size: 14.5px;
  line-height: 1.55;
  color: var(--ink2);
  max-width: 66ch;
  margin: 0;
}
.hero-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  margin-top: 10px;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 12px;
  color: var(--mute);
}
.hero-num-wrap { text-align: right; }
.hero-num {
  font-family: 'Playfair Display', Georgia, serif;
  font-weight: 700;
  font-size: clamp(44px, 6.5vw, 82px);
  line-height: 0.9;
  letter-spacing: -0.03em;
  color: var(--accent-text);
  display: block;
}
.hero-num-cap {
  font-size: 12px;
  color: var(--mute);
  margin-top: 5px;
  display: block;
}

/* Metrics Strip inside Hero Card */
.metrics-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  padding-top: 16px;
}
.metric-item {
  background: var(--surface);
  border: 1px solid var(--hair-soft);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.metric-val {
  font-family: 'JetBrains Mono', ui-monospace, Consolas, monospace;
  font-size: 20px;
  font-weight: 700;
  color: var(--ink);
  line-height: 1.2;
}
.metric-val.le-val { color: var(--accent-2-text); }
.metric-val.ch-val { color: var(--accent-text); }
.metric-val.gw-val { color: var(--glow-text); }
.metric-val.sp-val { color: var(--spec-text); }
.metric-lbl { font-size: 12px; color: var(--mute); line-height: 1.3; }

/* Sticky Smartphone-First Filter Bar */
.controls-sticky {
  position: sticky;
  top: 0;
  z-index: 40;
  margin-inline: calc(-1 * var(--pad-x));
  padding: 10px var(--pad-x);
  background: var(--glass);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border-top: 1px solid var(--card-border);
  border-bottom: 1px solid var(--card-border);
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.06);
}
.controls-inner { max-width: 1040px; margin: 0 auto; }
.search-row { display: flex; gap: 8px; align-items: center; }
.search-wrap { position: relative; flex: 1 1 auto; min-width: 0; }
.search-input {
  width: 100%;
  height: 42px;
  padding: 0 36px 0 13px;
  font-family: inherit;
  font-size: 16px;
  color: var(--ink);
  background: var(--paper);
  border: 1px solid var(--hair);
  border-radius: 9px;
  outline: none;
  -webkit-appearance: none;
}
.search-input::placeholder { color: var(--mute); }
.search-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-bg); }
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
  font-size: 19px;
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
  border-radius: 9px;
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
.sticky-theme-btn {
  height: 42px;
  padding: 0 11px;
  border: 1px solid var(--hair);
  border-radius: 9px;
  background: var(--paper);
  color: var(--ink);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  flex: 0 0 auto;
}
.sticky-theme-btn:hover { border-color: var(--accent); color: var(--accent-text); }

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
.pill:hover { border-color: var(--accent); color: var(--ink); }
.pill.active { background: var(--pill-active-bg); border-color: var(--pill-active-bg); color: var(--pill-active-ink); }
.pill.active .pill-cnt { color: rgba(255, 255, 255, 0.8); }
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
  height: 37px;
  padding: 0 10px;
  border: 1px solid var(--hair);
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font-family: inherit;
  font-size: 13.5px;
  max-width: 100%;
  flex: 1 1 180px;
  min-width: 150px;
}
.flt-select:focus { border-color: var(--accent); outline: none; }
.reset-btn {
  height: 37px;
  padding: 0 13px;
  border: 1px solid var(--hair);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink2);
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.reset-btn:hover { border-color: var(--accent); color: var(--accent-text); }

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
  font-weight: 600;
}
.jump-link:hover { text-decoration: underline; }

/* Alphabet Quick-Jump Bar */
.alpha-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin: 14px 0 4px;
  padding: 10px 12px;
  background: var(--paper);
  border: 1px solid var(--card-border);
  border-radius: 10px;
  box-shadow: var(--card-shadow);
}
.alpha-btn {
  min-width: 30px;
  height: 30px;
  padding: 0 7px;
  border: 1px solid var(--hair-soft);
  border-radius: 6px;
  background: var(--surface);
  color: var(--ink2);
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.alpha-btn:hover { border-color: var(--accent); color: var(--accent-text); }
.alpha-btn.active { background: var(--accent); border-color: var(--accent); color: #fff; }
.alpha-btn.disabled { opacity: 0.32; cursor: default; pointer-events: none; }

/* Distribution Chart Card */
.chart-box {
  margin-top: 16px;
  background: var(--paper);
  border: 1px solid var(--card-border);
  border-radius: 12px;
  padding: 14px 18px;
  box-shadow: var(--card-shadow);
}
.chart-summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-weight: 700;
  font-size: 15.5px;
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
.bar-track { height: 18px; background: var(--surface); border: 1px solid var(--hair-soft); border-radius: 4px; overflow: hidden; }
.bar-fill { height: 100%; background: #64748B; border-radius: 3px; min-width: 4px; }
.bar-item.is-primary .bar-fill { background: var(--accent); }
.bar-item.is-le .bar-fill { background: var(--accent-2); }
.bar-item.is-glow .bar-fill { background: #10B981; }
.bar-val {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}
.bar-item.is-primary .bar-val { color: var(--accent-text); }
.bar-item.is-le .bar-val { color: var(--accent-2-text); }

/* Badges & Compact Inline Tags */
.chip-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  border: 1px solid var(--hair-soft);
  background: var(--surface);
  color: var(--ink2);
}
.chip-box {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 700;
}
.chip-sku {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  cursor: pointer;
}
.chip-sku:hover { border-color: var(--accent); color: var(--accent-text); }
.chip-series { cursor: pointer; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.chip-series:hover { border-color: var(--accent); color: var(--accent-text); }
.chip-le { background: var(--accent-2-bg); border-color: var(--accent-2-border); color: var(--accent-2-text); }
.chip-glow { background: var(--glow-bg); border-color: var(--glow-border); color: var(--glow-text); }
.chip-spec { background: var(--spec-bg); border-color: var(--spec-border); color: var(--spec-text); }
.chip-ean { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent-text); }

.tag {
  display: inline-block;
  font-size: 11.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 5px;
  margin: 2px 4px 0 0;
  white-space: nowrap;
  background: var(--surface);
  border: 1px solid var(--hair-soft);
  color: var(--ink2);
}
.tag-chase, .tag-le { background: var(--accent-2-bg); border-color: var(--accent-2-border); color: var(--accent-2-text); }
.tag-glow, .tag-photo, .tag-live { background: var(--glow-bg); border-color: var(--glow-border); color: var(--glow-text); }
.tag-spec, .tag-series { background: var(--spec-bg); border-color: var(--spec-border); color: var(--spec-text); }
.tag-cobalt { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent-text); }
.tag-mute { color: var(--mute); font-weight: 500; }
.item-kind {
  font-family: 'Playfair Display', Georgia, serif;
  font-style: italic;
  font-size: 13.5px;
  color: var(--mute);
  margin-left: 4px;
}

/* Lightbox, Toast, Back-to-top */
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(10, 15, 28, 0.92);
  display: none;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.lightbox.open { display: flex; }
.lightbox img {
  max-width: 96vw;
  max-height: 78vh;
  object-fit: contain;
  background: #fff;
  border-radius: 8px;
  padding: 6px;
}
.lb-bar {
  margin-top: 12px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px 12px;
  align-items: center;
  color: #fff;
  font-size: 13px;
}
.lb-btn {
  padding: 8px 14px;
  border: 1px solid rgba(255,255,255,0.35);
  border-radius: 7px;
  background: rgba(255,255,255,0.14);
  color: #fff;
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
}
.toast {
  position: fixed;
  bottom: 22px;
  left: 50%;
  transform: translateX(-50%) translateY(20px);
  z-index: 110;
  background: #0F172A;
  color: #F8FAFC;
  border: 1px solid #334155;
  padding: 8px 16px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  box-shadow: 0 8px 24px rgba(0,0,0,0.3);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.18s ease, transform 0.18s ease;
}
.toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
.top-fab {
  position: fixed;
  right: 16px;
  bottom: 20px;
  z-index: 80;
  height: 40px;
  padding: 0 14px;
  border: 1px solid var(--card-border);
  border-radius: 999px;
  background: var(--paper);
  color: var(--ink);
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.22);
  cursor: pointer;
  display: none;
}
.top-fab.show { display: inline-flex; align-items: center; }

.empty-filter {
  display: none;
  text-align: center;
  padding: 36px 18px;
  background: var(--paper);
  border: 1px solid var(--card-border);
  border-radius: 12px;
  color: var(--mute);
  margin-top: 16px;
}

/* Smartphone Overrides */
@media screen and (max-width: 719px) {
  body { padding: 12px 10px 72px; }
  .hero-card { padding: 14px 14px 14px; border-radius: 12px; }
  .controls-sticky { margin-inline: -10px; padding: 8px 10px; }
  .hero { grid-template-columns: 1fr; gap: 8px; padding-bottom: 12px; }
  .hero-num-wrap { text-align: left; display: flex; align-items: baseline; gap: 10px; }
  .hero-num { font-size: 42px; }
  .hero-num-cap { margin-top: 0; }
  .metrics-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding-top: 12px; }
  .metric-item { padding: 8px 10px; }
  .metric-val { font-size: 18px; }
  .filter-toggle-btn { display: inline-flex; }
  .pill-strip { flex-wrap: nowrap; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; padding-bottom: 2px; }
  .pill-strip::-webkit-scrollbar { display: none; }
  .extra-filters { display: none; padding-top: 4px; }
  .extra-filters.open { display: grid; grid-template-columns: 1fr; gap: 8px; }
  .flt-select { font-size: 16px; height: 40px; width: 100%; }
  .reset-btn { height: 40px; width: 100%; }
  .alpha-bar { flex-wrap: nowrap; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; padding: 8px; }
  .alpha-bar::-webkit-scrollbar { display: none; }
  .alpha-btn { flex: 0 0 auto; }
}
@media screen and (max-width: 520px) {
  .bar-item { grid-template-columns: minmax(0, 1fr) 44px; gap: 2px 8px; }
  .bar-label { grid-column: 1 / -1; text-align: left; font-size: 13px; }
  .bar-track { height: 14px; }
}
`;


// ===================== FULL DATABASE (/db) MOBILE EDITORIAL HTML EXPORTER =====================
const HIST_TYPES = [
  ["new_photo_leak", "НОВЫЙ СЛИВ С ФОТО", "ht-photo"],
  ["got_photos", "ДОБАВЛЕНЫ ФОТО", "ht-photo"],
  ["went_live", "ВЫШЛА НА САЙТ", "ht-live"],
  ["limited_update", "ЛИМИТКА / ТИРАЖ", "ht-lim"],
  ["new_series_figure", "НОВАЯ СЕРИЯ", "ht-series"],
  ["field_update", "ОБНОВЛЕНИЕ ДАННЫХ", "ht-field"],
  ["ean_unlocked", "РАСКРЫТА ПО EAN", "ht-ean"],
  ["new_extra_data", "НОВАЯ 404 С ДАННЫМИ", "ht-new"],
  ["new_figure_in_series", "НОВАЯ ФИГУРКА", "ht-new"],
  ["box_only_update", "НОМЕР КОРОБКИ", "ht-box"],
  ["new_plain_stub", "НОВАЯ 404", "ht-new"],
  ["eu_buyable", "МОЖНО КУПИТЬ В ЕВРОПЕ", "ht-live"],
  ["eu_live", "СТРАНИЦА ОТКРЫТА В ЕВРОПЕ", "ht-live"],
  ["eu_drop", "СТАРТ ПРОДАЖ В ЕВРОПЕ", "ht-live"],
  ["eu_update", "ДАННЫЕ ИЗ ЕВРОПЫ", "ht-field"]
];
const HIST_TYPE_IDX = new Map(HIST_TYPES.map((t, idx) => [t[0], idx]));

function toUnixMin(isoStr) {
  const ms = Date.parse(isoStr || "");
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 60000);
}

export function buildFullDbHtmlPackage(stateData, options = {}) {
  const rawItems = Array.isArray(stateData?.items) ? stateData.items : [];
  const externalHistoryEvents = Array.isArray(options.historyEvents) ? options.historyEvents : [];
  const validInitialTabs = new Set(["all", "named", "photos", "limited", "chase", "glow", "flocked", "eta", "unnamed", "live"]);
  const validSlices = new Set(["all", "named", "photos", "limited"]);
  const onlyFilter = validSlices.has(options.onlyFilter) ? options.onlyFilter : "all";
  const initialTab = onlyFilter !== "all" ? "all" : validInitialTabs.has(options.initialTab) ? options.initialTab : "all";

  // Pre-index external history.json events by SKU for full timeline merge
  const extHistBySku = new Map();
  for (let i = 0; i < externalHistoryEvents.length; i++) {
    const ev = externalHistoryEvents[i];
    const s = Number(ev?.sku);
    if (!s || !ev?.ts) continue;
    let arr = extHistBySku.get(s);
    if (!arr) {
      arr = [];
      extHistBySku.set(s, arr);
    }
    arr.push(ev);
  }
  const historyPayloadMap = {};
  let withHistoryCount = 0;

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

    const name = String(r.name || "").trim();
    const eanName = String(r.eanName || "").trim();
    const hasName = Boolean(name || eanName);
    const imgs = Array.isArray(r.images) ? r.images.filter(Boolean) : [];
    const hasPhotos = Boolean(r.hasPhotos || imgs.length > 0);
    const isLimitedPre = isTrueLimitedRecord(r);

    // Slice filter for dedicated lightweight exports (/db_named, /db_photos, /db_le)
    if (onlyFilter !== "all") {
      if (isWentLive) continue;
      if (onlyFilter === "named" && !hasName) continue;
      if (onlyFilter === "photos" && !hasPhotos) continue;
      if (onlyFilter === "limited" && !isLimitedPre) continue;
    }

    if (isWentLive) {
      wentLiveCount++;
    } else {
      active404++;
      if (sku < minSku) minSku = sku;
      if (sku > maxSku) maxSku = sku;
    }

    const box = String(r.boxNumber || r.eanBoxNumber || "").trim();
    const seriesStr = String(r.series || "").trim() || "Без серии";
    const seriesIdx = getSeriesIdx(seriesStr);
    const price = String(r.priceFormatted || "").trim();

    const rawLoy = String(r.loyaltyExclusiveFlag || "").trim();
    const cleanLoy = isRegularStoreOrExclusiveFlag(rawLoy) ? "" : rawLoy;
    const cleanExcl =
      String(r.exclusivity || r.retailerName || "").trim() ||
      (/exclusive/i.test(rawLoy) && !/limited/i.test(rawLoy) ? rawLoy : "");

    const isLimited = isLimitedPre;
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

    // Collect & deduplicate complete chronological update history for this SKU (state.changeLog + history.json)
    const skuHistRaw = [];
    const seenHistSig = new Set();
    let earliestMin = toUnixMin(r.firstSeenAt);
    const checkedMin = toUnixMin(r.checkedAt);
    const pushHistEvent = (tsIso, typeKey, changesArr, notesArr) => {
      const uMin = toUnixMin(tsIso);
      if (!uMin) return;
      if (!earliestMin || uMin < earliestMin) earliestMin = uMin;
      const tIdx = HIST_TYPE_IDX.has(typeKey) ? HIST_TYPE_IDX.get(typeKey) : 5;
      const cleanC = Array.isArray(changesArr)
        ? changesArr
            .map((c) => (Array.isArray(c) ? [String(c[0] || "").trim(), String(c[1] || "").trim(), String(c[2] || "").trim()] : [String(c?.field || "").trim(), String(c?.before || "").trim(), String(c?.after || "").trim()]))
            .filter((c) => c[0] || c[2])
        : [];
      const cleanN =
        cleanC.length > 0
          ? []
          : Array.isArray(notesArr)
          ? notesArr.map((n) => String(n || "").trim()).filter(Boolean).slice(0, 6)
          : [];
      const sig = `${uMin}|${tIdx}|${JSON.stringify(cleanC)}|${JSON.stringify(cleanN)}`;
      if (seenHistSig.has(sig)) return;
      seenHistSig.add(sig);
      skuHistRaw.push(cleanN.length > 0 ? [uMin, tIdx, cleanC, cleanN] : [uMin, tIdx, cleanC]);
    };

    if (Array.isArray(r.changeLog)) {
      for (let hi = 0; hi < r.changeLog.length; hi++) {
        const ce = r.changeLog[hi];
        if (ce && ce.ts) pushHistEvent(ce.ts, ce.t || "field_update", ce.c || [], ce.n || []);
      }
    }
    const extList = extHistBySku.get(sku);
    if (extList) {
      for (let hi = 0; hi < extList.length; hi++) {
        const ee = extList[hi];
        pushHistEvent(ee.ts, ee.type || "field_update", ee.changes || [], ee.notes || []);
      }
    }
    skuHistRaw.sort((a, b) => b[0] - a[0]);
    const hasHistory = skuHistRaw.length > 0;
    if (hasHistory) {
      historyPayloadMap[sku] = skuHistRaw;
      if (!isWentLive) withHistoryCount++;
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
    if (hasHistory) flags |= 512;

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
    if (r.eu && (r.eu.price || r.eu.flag || r.eu.online || r.eu.dropText)) {
      const euState = r.eu.buyable
        ? r.eu.preorder ? "Предзаказ открыт" : "В продаже"
        : r.eu.online ? "Страница открыта, купить нельзя" : "Страница закрыта";
      meta.eu = [r.eu.price || "", [euState, r.eu.flag].filter(Boolean).join(" · "), r.eu.dropText || "", r.eu.online ? r.eu.url || "" : ""];
    }
    if (earliestMin) meta.fs = earliestMin;
    if (checkedMin) meta.ck = checkedMin;
    if (hasHistory) meta.lu = skuHistRaw[0][0];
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

  rows.sort((a, b) => {
    const pa = a[7] & 1 ? 1 : 0;
    const pb = b[7] & 1 ? 1 : 0;
    if (pb !== pa) return pb - pa;
    const na = a[7] & 2 ? 1 : 0;
    const nb = b[7] & 2 ? 1 : 0;
    if (nb !== na) return nb - na;
    return b[0] - a[0];
  });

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
        <td class="tags-cell">${tags.length ? tags.join("") : "—"}</td>
        <td class="sku-cell"><a href="#catalog" class="le-sku-link" data-jump-sku="${lr.sku}">${lr.sku}</a></td>
      </tr>`;
    })
    .join("");

  const updatedAtStr = formatKztDate(stateData?.updatedAt || new Date().toISOString(), true);
  const rangeStr = minSku < Infinity ? `${minSku}–${maxSku}` : "91000–105000";

  const sliceMeta = {
    all: {
      title: `Полная база Funko 404 — ${active404} позиций`,
      kicker: "FUNKO 404 MONITOR · ПОЛНАЯ БАЗА (12 БАЗ EAN)",
      h1: "Полная база Funko 404",
      deck: `Все скрытые 404-карточки в диапазоне SKU ${rangeStr} с расшифровкой по 12 базам EAN, номерами коробок, лимитками и официальными фото. Нажми на любую позицию, чтобы открыть фото, EAN, ссылки и историю обновлений.`,
      numCap: "активных 404 позиций",
      allPill: "Все 404",
      filePrefix: "Funko_Full_DB",
      tgTitle: "ПОЛНАЯ БАЗА FUNKO 404"
    },
    named: {
      title: `База Funko 404: С именем — ${active404} позиций`,
      kicker: "FUNKO 404 MONITOR · ВЫБОРКА «С ИМЕНЕМ»",
      h1: "База Funko 404 — С именем",
      deck: `Только скрытые 404-карточки с раскрытым названием (Funko + 12 баз EAN) в диапазоне SKU ${rangeStr}. Без пустых безымянных карточек — быстрый лёгкий файл.`,
      numCap: "404 позиций с именем",
      allPill: "Все с именем",
      filePrefix: "Funko_DB_Named",
      tgTitle: "БАЗА FUNKO 404 — ТОЛЬКО С ИМЕНЕМ"
    },
    photos: {
      title: `База Funko 404: С официальными фото — ${active404} позиций`,
      kicker: "FUNKO 404 MONITOR · ВЫБОРКА «С ФОТО»",
      h1: "База Funko 404 — С фото",
      deck: `Только скрытые 404-карточки, у которых уже загружены официальные изображения на сервере Funko (диапазон SKU ${rangeStr}).`,
      numCap: "404 позиций с фото",
      allPill: "Все с фото",
      filePrefix: "Funko_DB_Photos",
      tgTitle: "БАЗА FUNKO 404 — ТОЛЬКО С ОФИЦИАЛЬНЫМИ ФОТО"
    },
    limited: {
      title: `База Funko 404: Limited Edition — ${active404} позиций`,
      kicker: "FUNKO 404 MONITOR · ВЫБОРКА «LIMITED EDITION»",
      h1: "Limited Edition (404)",
      deck: `Только лимитированные 404-выпуски (Supreme / Elite / Ultra LE и тиражные лимитки, без обычных Retail Exclusives) в диапазоне SKU ${rangeStr}.`,
      numCap: "лимиток в базе 404",
      allPill: "Все лимитки",
      filePrefix: "Funko_DB_LE",
      tgTitle: "БАЗА FUNKO 404 — ТОЛЬКО LIMITED EDITION"
    }
  }[onlyFilter];

  const payload = {
    S: seriesDict,
    R: sourceDict,
    D: rows,
    H: historyPayloadMap,
    HT: HIST_TYPES.map((t) => [t[1], t[2]]),
    initTab: initialTab
  };

  const html = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escHtml(sliceMeta.title)}</title>
${THEME_INIT_SCRIPT}
${GOOGLE_FONTS_LINK}
<style>
${SHARED_EDITORIAL_CSS}

/* Limited Edition Card Band */
.le-band {
  margin-top: 16px;
  background: var(--band);
  border: 1px solid var(--card-border);
  border-top: 3px solid var(--accent-2);
  border-radius: 14px;
  padding: 18px 20px 20px;
  box-shadow: var(--card-shadow);
}
.le-controls { display: flex; gap: 8px; flex-wrap: wrap; margin: 12px 0 14px; }
.le-btn {
  padding: 6px 12px;
  border: 1px solid var(--hair);
  border-radius: 999px;
  background: var(--paper);
  color: var(--ink2);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.le-btn.active { background: var(--accent-2); border-color: var(--accent-2); color: #fff; }
.table-wrap { width: 100%; overflow-x: auto; background: var(--paper); border: 1px solid var(--card-border); border-radius: 10px; padding: 0 12px; }
table.le-table { width: 100%; border-collapse: collapse; font-size: 13.8px; text-align: left; }
.le-table thead th {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--mute);
  padding: 10px 10px 10px 0;
  border-bottom: 1.5px solid var(--hair);
}
.le-table tbody td {
  padding: 9px 10px 9px 0;
  border-bottom: 1px solid var(--hair-soft);
  vertical-align: middle;
  color: var(--ink);
}
.le-table tbody tr:last-child td { border-bottom: none; }
.le-table tbody tr { cursor: pointer; }
.le-table tbody tr:hover { background: var(--surface); }
.le-table.hide-unnamed tr.le-unnamed { display: none; }
.q-cell, .num-cell, .sku-cell {
  font-family: 'JetBrains Mono', monospace;
  font-size: 12.5px;
  white-space: nowrap;
}
.q-cell { color: var(--mute); }
.num-cell { font-weight: 700; color: var(--accent-text); }
.muted-num { color: var(--mute) !important; font-weight: 400 !important; }
.sku-cell { text-align: right; padding-right: 0 !important; }
.le-table thead th:last-child { text-align: right; padding-right: 0; }
.le-sku-link { color: var(--accent-text); text-decoration: none; font-weight: 700; }
.tier-cell { white-space: nowrap; font-size: 12.5px; font-weight: 700; }
.tier-ultra { color: var(--accent-2-text); }
.tier-elite { color: var(--spec-text); }
.tier-supreme { color: var(--ink2); }

/* Series Cards Grid (Clearly Separated Cards on Canvas) */
.catalog-sec { margin-top: 20px; }
.sec-head-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.sec-total {
  font-family: 'JetBrains Mono', monospace;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--mute);
  white-space: nowrap;
}
.series-grid {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.series-grid.flat-mode {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.series-group {
  background: var(--paper);
  border: 1px solid var(--card-border);
  border-radius: 13px;
  box-shadow: var(--card-shadow);
  overflow: hidden;
  min-width: 0;
}
.series-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--surface);
  border-bottom: 1px solid var(--hair-soft);
}
.series-head h3 { overflow-wrap: break-word; min-width: 0; font-size: 16px; letter-spacing: -0.01em; }
.series-head-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.series-sub-cnt {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--glow-bg);
  color: var(--glow-text);
  border: 1px solid var(--glow-border);
  white-space: nowrap;
}
.series-cnt {
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
  font-weight: 700;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--accent-bg);
  color: var(--accent-text);
  border: 1px solid var(--accent-border);
  white-space: nowrap;
}
.leak-list { list-style: none; margin: 0; padding: 0; }
.leak-item { border-bottom: 1px solid var(--hair-soft); }
.leak-item:last-child { border-bottom: none; }

/* Flat mode renders each figure as its own distinct card */
.flat-card {
  background: var(--paper);
  border: 1px solid var(--card-border);
  border-radius: 11px;
  box-shadow: var(--card-shadow);
  overflow: hidden;
}
.leak-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px 14px;
  align-items: center;
  padding: 11px 16px;
  font-size: 14.5px;
  line-height: 1.42;
  cursor: pointer;
  transition: background 0.12s ease;
}
.leak-row.has-thumb {
  grid-template-columns: 48px minmax(0, 1fr) auto;
}
.leak-row:hover { background: var(--surface); }
.row-thumb {
  width: 48px;
  height: 48px;
  object-fit: contain;
  background: var(--img-stage);
  border: 1px solid var(--hair-soft);
  border-radius: 7px;
  padding: 2px;
}
.item-main { color: var(--ink); overflow-wrap: break-word; min-width: 0; }
.row-title-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; }
.row-box-pill {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 11.5px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--accent-bg);
  border: 1px solid var(--accent-border);
  color: var(--accent-text);
  white-space: nowrap;
}
.row-box-pill.muted {
  background: var(--surface);
  border-color: var(--hair-soft);
  color: var(--mute);
  font-weight: 500;
}
.unnamed-lbl { color: var(--mute); font-weight: 400; }
.row-tags { margin-top: 3px; line-height: 1.3; }
.row-series-sub {
  font-size: 12px;
  color: var(--mute);
  margin-top: 3px;
}
.item-sku-col {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  white-space: nowrap;
}
.item-sku {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 12px;
  font-weight: 600;
  color: var(--mute);
}
.row-caret { font-size: 11px; color: var(--mute); }

/* Inline Detail Drawer on Tap */
.detail-drawer {
  background: var(--surface);
  border-top: 1px solid var(--hair-soft);
  border-left: 3px solid var(--accent);
  padding: 12px 14px 14px;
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
  width: 92px;
  height: 92px;
  border: 1px solid var(--hair);
  border-radius: 7px;
  background: var(--img-stage);
  padding: 4px;
  cursor: pointer;
}
.drawer-photo-btn img { width: 100%; height: 100%; object-fit: contain; }
.drawer-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(145px, 1fr));
  gap: 8px 12px;
  font-size: 12.5px;
  margin-bottom: 12px;
}
.dg-item span { display: block; font-size: 10.5px; color: var(--mute); text-transform: uppercase; letter-spacing: 0.03em; }
.dg-item strong { color: var(--ink); font-family: 'JetBrains Mono', monospace; font-size: 12.5px; word-break: break-word; }
.dg-item strong.txt { font-family: inherit; font-weight: 600; }
.dg-copy { cursor: pointer; }
.dg-copy:hover { color: var(--accent-text); }
.drawer-links { display: flex; flex-wrap: wrap; gap: 7px; font-size: 12.5px; }
.drawer-link {
  display: inline-flex;
  align-items: center;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--hair);
  background: var(--paper);
  color: var(--ink);
  text-decoration: none;
  font-weight: 600;
}
.drawer-link:hover { border-color: var(--accent); color: var(--accent-text); }
.drawer-link.primary { background: var(--accent); border-color: var(--accent); color: #fff; }

/* Per-Card Collapsible Update History */
.drawer-hist-bar {
  margin-top: 11px;
  padding-top: 10px;
  border-top: 1px dashed var(--hair);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.hist-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--hair);
  background: var(--paper);
  color: var(--ink);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 0.14s, background 0.14s, color 0.14s;
}
.hist-toggle-btn:hover { border-color: var(--accent); color: var(--accent-text); }
.hist-toggle-btn[aria-expanded="true"] {
  border-color: var(--accent);
  background: var(--accent-bg);
  color: var(--accent-text);
}
.hist-cnt {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 19px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--hair-soft);
  color: var(--mute);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  font-weight: 700;
}
.hist-cnt.has-upd {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.hist-arrow { font-size: 11px; opacity: 0.78; }
.drawer-hist-body {
  margin-top: 10px;
  background: var(--paper);
  border: 1px solid var(--card-border);
  border-radius: 10px;
  padding: 10px 12px;
}
.drawer-hist-body[hidden] { display: none; }
.hist-meta-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 4px 12px;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--hair-soft);
  font-size: 11.5px;
  color: var(--mute);
  font-family: 'JetBrains Mono', monospace;
}
.hist-meta-head strong { color: var(--ink); font-family: inherit; font-size: 12.5px; }
.hist-empty {
  font-size: 12.5px;
  color: var(--mute);
  padding: 4px 0;
  line-height: 1.45;
}
.hist-timeline {
  list-style: none;
  margin: 0;
  padding: 0 0 0 12px;
  border-left: 2px solid var(--hair);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.hist-ev { position: relative; }
.hist-ev::before {
  content: "";
  position: absolute;
  left: -17px;
  top: 5px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  border: 2px solid var(--paper);
}
.hist-ev-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px 8px;
  margin-bottom: 4px;
}
.hist-ts {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--mute);
}
.hist-badge {
  display: inline-block;
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--hair-soft);
  background: var(--surface);
  color: var(--ink2);
  letter-spacing: 0.02em;
}
.hist-badge.ht-photo, .hist-badge.ht-live { background: var(--glow-bg); border-color: var(--glow-border); color: var(--glow-text); }
.hist-badge.ht-lim { background: var(--accent-2-bg); border-color: var(--accent-2-border); color: var(--accent-2-text); }
.hist-badge.ht-series { background: var(--spec-bg); border-color: var(--spec-border); color: var(--spec-text); }
.hist-badge.ht-ean, .hist-badge.ht-field { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent-text); }
.hist-diffs {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--ink);
}
.hist-diff-row { word-break: break-word; }
.hist-field { font-weight: 700; color: var(--ink2); margin-right: 4px; }
.hist-before {
  display: inline;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent-2-bg);
  color: var(--accent-2-text);
  text-decoration: line-through;
  font-size: 12px;
}
.hist-arr { color: var(--mute); margin: 0 5px; font-weight: 700; }
.hist-after {
  display: inline;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--glow-bg);
  color: var(--glow-text);
  font-weight: 600;
  font-size: 12px;
}
.hist-note { color: var(--ink2); }

.more-in-ser {
  padding: 8px 14px;
  background: var(--surface);
  border-top: 1px solid var(--hair-soft);
  font-size: 12px;
  color: var(--mute);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.more-ser-btn {
  border: 1px solid var(--hair);
  background: var(--paper);
  color: var(--accent-text);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

/* Pagination */
.pager {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 20px;
}
.pager-btn {
  padding: 10px 20px;
  border: 1px solid var(--accent);
  border-radius: 9px;
  background: var(--accent);
  color: #fff;
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.pager-btn:hover { opacity: 0.92; }
.pager-btn.sec { border-color: var(--hair); background: var(--paper); color: var(--ink); }
.pager-btn.sec:hover { border-color: var(--accent); color: var(--accent-text); }

@media screen and (max-width: 960px) {
  .series-grid { grid-template-columns: 1fr; gap: 14px; }
}
@media screen and (max-width: 719px) {
  .le-band { padding: 14px 12px 14px; border-radius: 12px; }
  .table-wrap { padding: 0 10px; }
  .le-table thead { display: none; }
  .le-table, .le-table tbody, .le-table tr, .le-table td { display: block; width: 100%; }
  .le-table tr {
    padding: 10px 0;
    border-bottom: 1px solid var(--hair-soft);
    display: flex;
    flex-wrap: wrap;
    gap: 3px 10px;
    align-items: baseline;
  }
  .le-table tbody td { border: none; padding: 0; width: auto; }
  .le-table .name-cell { flex: 1 0 100%; order: 2; font-size: 14px; margin: 2px 0; }
  .le-table .num-cell { order: 1; }
  .le-table .q-cell { order: 1; }
  .le-table .sku-cell { order: 1; margin-left: auto; text-align: right; }
  .le-table .tier-cell { order: 3; }
  .le-table .tags-cell { order: 4; }
}
@media screen and (max-width: 520px) {
  .leak-row { padding: 10px 12px; }
  .drawer-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
</head>
<body>
<div class="page">
  <header class="hero-card">
    <div class="hero-top-bar">
      <span class="hero-kicker">${escHtml(sliceMeta.kicker)}</span>
      <button type="button" class="theme-btn" data-theme-toggle>Тема: Светлая</button>
    </div>
    <div class="hero">
      <div>
        <h1>${escHtml(sliceMeta.h1)}</h1>
        <p class="hero-deck">${escHtml(sliceMeta.deck)}</p>
        <div class="hero-meta">
          <span>Актуальность: ${escHtml(updatedAtStr)}</span>
          <span>Расшифровано по EAN: ${eanDecodedCount}</span>
          <span>С датой ETA: ${etaCount}</span>
          ${onlyFilter === "all" ? `<span>Вышли на сайт: ${wentLiveCount}</span>` : ""}
        </div>
      </div>
      <div class="hero-num-wrap">
        <span class="hero-num">${active404}</span>
        <span class="hero-num-cap">${escHtml(sliceMeta.numCap)}</span>
      </div>
    </div>

    <div class="metrics-strip">
      <div class="metric-item">
        <span class="metric-val ch-val">${namedCount}</span>
        <span class="metric-lbl">С именем (Funko + 12 баз EAN)</span>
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
  </header>

  <section class="controls-sticky">
    <div class="controls-inner">
      <div class="search-row">
        <div class="search-wrap">
          <input type="search" id="searchInput" class="search-input" placeholder="Поиск: имя, SKU, серия, #коробка, EAN..." />
          <button type="button" id="searchClear" class="search-clear" aria-label="Очистить поиск">×</button>
        </div>
        <button type="button" id="filterToggle" class="filter-toggle-btn">Фильтры <span id="filterDot" class="filter-dot" style="display:none">0</span></button>
        <button type="button" class="sticky-theme-btn" data-theme-toggle title="Переключить тему">Тёмная</button>
      </div>
      <div class="pill-strip" id="filterTabs">
        <button type="button" class="pill${initialTab === "all" ? " active" : ""}" data-tab="all">${escHtml(sliceMeta.allPill)} <span class="pill-cnt">${active404}</span></button>
        ${onlyFilter !== "named" && namedCount > 0 ? `<button type="button" class="pill${initialTab === "named" ? " active" : ""}" data-tab="named">С именем <span class="pill-cnt">${namedCount}</span></button>` : ""}
        ${onlyFilter !== "photos" && photoCount > 0 ? `<button type="button" class="pill${initialTab === "photos" ? " active" : ""}" data-tab="photos">С фото <span class="pill-cnt">${photoCount}</span></button>` : ""}
        ${onlyFilter !== "limited" && limitedCount > 0 ? `<button type="button" class="pill${initialTab === "limited" ? " active" : ""}" data-tab="limited">Limited Edition <span class="pill-cnt">${limitedCount}</span></button>` : ""}
        ${chaseCount > 0 ? `<button type="button" class="pill${initialTab === "chase" ? " active" : ""}" data-tab="chase">Chase <span class="pill-cnt">${chaseCount}</span></button>` : ""}
        ${glowCount > 0 ? `<button type="button" class="pill${initialTab === "glow" ? " active" : ""}" data-tab="glow">Glow <span class="pill-cnt">${glowCount}</span></button>` : ""}
        ${flockedCount > 0 ? `<button type="button" class="pill${initialTab === "flocked" ? " active" : ""}" data-tab="flocked">Flocked <span class="pill-cnt">${flockedCount}</span></button>` : ""}
        ${etaCount > 0 ? `<button type="button" class="pill${initialTab === "eta" ? " active" : ""}" data-tab="eta">С датой ETA <span class="pill-cnt">${etaCount}</span></button>` : ""}
        ${unnamedCount > 0 ? `<button type="button" class="pill${initialTab === "unnamed" ? " active" : ""}" data-tab="unnamed">Без имени <span class="pill-cnt">${unnamedCount}</span></button>` : ""}
        ${wentLiveCount > 0 ? `<button type="button" class="pill${initialTab === "live" ? " active" : ""}" data-tab="live">Вышли на сайт <span class="pill-cnt">${wentLiveCount}</span></button>` : ""}
      </div>
      <div class="extra-filters" id="extraFilters">
        <select id="seriesSelect" class="flt-select" aria-label="Фильтр по серии"></select>
        <select id="sourceSelect" class="flt-select" aria-label="Фильтр по источнику"></select>
        <select id="sortSelect" class="flt-select" aria-label="Вид и сортировка">
          <option value="grouped_alpha">По сериям (алфавит A–Z)</option>
          <option value="grouped_rich">По сериям (сначала с фото и именами)</option>
          <option value="recent_upd">Списком: по последнему обновлению</option>
          <option value="photos">Списком: сначала с фото и именем</option>
          <option value="sku_desc">Списком: новые SKU сверху</option>
          <option value="sku_asc">Списком: старые SKU сверху</option>
          <option value="box_asc">Списком: по номеру коробки (#)</option>
          <option value="eta_asc">Списком: по дате релиза / ETA</option>
        </select>
        <button type="button" id="resetFilters" class="reset-btn">Сбросить</button>
      </div>
      <div class="status-bar">
        <span id="shownInfo">Загрузка базы...</span>
        <span>${limitedRows.length > 0 ? `<a href="#sec-le" class="jump-link">Limited Edition (${limitedRows.length})</a> · ` : ""}<a href="#catalog" class="jump-link">К каталогу</a></span>
      </div>
    </div>
  </section>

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
      ? `<section id="sec-le" class="le-band">
          <details id="leDetails">
            <summary class="chart-summary">
              <h2>Limited Edition — ${limitedRows.length} позиций</h2>
              <span class="chart-summary-hint">${limitedNamedCount} с именем · нажми чтобы раскрыть</span>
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
        </section>`
      : ""
  }

  <section id="catalog" class="catalog-sec">
    <div class="sec-head-row">
      <h2 id="catalogTitle">Каталог 404</h2>
      <span class="sec-total" id="catalogTotal"></span>
    </div>
    <div class="alpha-bar" id="alphaBar" aria-label="Быстрый переход по алфавиту серий"></div>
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
<div class="toast" id="toast"></div>
<button type="button" class="top-fab" id="topFab">Наверх</button>

<script>
(function() {
  var PAYLOAD = ${safeJsonForScript(payload)};
  var S = PAYLOAD.S;
  var R = PAYLOAD.R;
  var D = PAYLOAD.D;
  var H = PAYLOAD.H || {};
  var HT = PAYLOAD.HT || [];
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
  var alphaBar = document.getElementById("alphaBar");
  var catalogGrid = document.getElementById("catalogGrid");
  var emptyFilter = document.getElementById("emptyFilter");
  var pager = document.getElementById("pager");
  var loadMoreBtn = document.getElementById("loadMoreBtn");
  var showAllBtn = document.getElementById("showAllBtn");
  var lightbox = document.getElementById("lightbox");
  var lbImg = document.getElementById("lbImg");
  var lbCap = document.getElementById("lbCap");
  var lbOpen = document.getElementById("lbOpen");
  var toast = document.getElementById("toast");
  var topFab = document.getElementById("topFab");

  var activeTab = PAYLOAD.initTab || "all";
  var activeLetter = "";
  var pageLimit = 120;
  var lastMatched = [];
  var openSku = 0;
  var toastTimer = null;

  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function() { toast.classList.remove("show"); }, 1800);
  }

  function syncThemeButtons() {
    var isDark = document.documentElement.getAttribute("data-theme") === "dark";
    var btns = document.querySelectorAll("[data-theme-toggle]");
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.classList.contains("theme-btn")) b.textContent = isDark ? "Тема: Тёмная" : "Тема: Светлая";
      else b.textContent = isDark ? "Светлая" : "Тёмная";
    }
  }
  syncThemeButtons();
  document.addEventListener("click", function(e) {
    var tb = e.target.closest("[data-theme-toggle]");
    if (!tb) return;
    var isDark = document.documentElement.getAttribute("data-theme") === "dark";
    var next = isDark ? "light" : "dark";
    if (next === "dark") document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
    try { localStorage.setItem("funko_html_theme", next); } catch (_) {}
    syncThemeButtons();
  });

  function compareAlpha(a, b) {
    var sa = String(a || "").trim(), sb = String(b || "").trim();
    if (sa === sb) return 0;
    if (!sa || sa === "Без серии") return 1;
    if (!sb || sb === "Без серии") return -1;
    var aL = /^[A-Za-zА-Яа-яЁё]/.test(sa), bL = /^[A-Za-zА-Яа-яЁё]/.test(sb);
    if (aL !== bL) return aL ? -1 : 1;
    return sa.localeCompare(sb, "en", { numeric: true, sensitivity: "base" });
  }

  function seriesLetterBucket(name) {
    var s = String(name || "").trim();
    if (!s || s === "Без серии") return "—";
    var ch = s.charAt(0).toUpperCase();
    if (ch >= "A" && ch <= "Z") return ch;
    return "0-9";
  }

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

  function formatKztFromMin(uMin) {
    if (!uMin) return "—";
    var d = new Date(uMin * 60000 + 5 * 3600000);
    var pad = function(n) { return n < 10 ? "0" + n : String(n); };
    return pad(d.getUTCDate()) + "." + pad(d.getUTCMonth() + 1) + "." + d.getUTCFullYear() + " " + pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()) + " KZT";
  }

  function renderCardHistoryHtml(row) {
    var sku = row[0], m = row[8] || {};
    var list = H[sku] || [];
    var out = '<div class="hist-meta-head"><strong>История обновлений карточки</strong><span>';
    if (m.fs) out += 'В базе с ' + esc(formatKztFromMin(m.fs));
    if (list.length > 0) out += (m.fs ? ' · ' : '') + 'Событий: ' + list.length;
    out += '</span></div>';

    if (list.length === 0) {
      out += '<div class="hist-empty">Изменений по этой карточке пока не зафиксировано.' + (m.ck ? ' Последняя проверка: <b>' + esc(formatKztFromMin(m.ck)) + '</b>.' : '') + '</div>';
      return out;
    }

    out += '<ul class="hist-timeline">';
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      var uMin = ev[0], tIdx = ev[1], changes = ev[2] || [], notes = ev[3] || [];
      var tMeta = HT[tIdx] || ["ОБНОВЛЕНИЕ", "ht-field"];
      out += '<li class="hist-ev">';
      out += '<div class="hist-ev-head"><span class="hist-ts">' + esc(formatKztFromMin(uMin)) + '</span><span class="hist-badge ' + esc(tMeta[1]) + '">' + esc(tMeta[0]) + '</span></div>';
      out += '<div class="hist-diffs">';
      if (changes.length > 0) {
        for (var j = 0; j < changes.length; j++) {
          var ch = changes[j];
          var f = ch[0], bef = ch[1], aft = ch[2];
          out += '<div class="hist-diff-row">';
          if (f) out += '<span class="hist-field">' + esc(f) + ':</span>';
          if (bef && aft) {
            out += '<span class="hist-before">' + esc(bef) + '</span><span class="hist-arr">→</span><span class="hist-after">' + esc(aft) + '</span>';
          } else if (aft) {
            out += '<span class="hist-after">' + esc(aft) + '</span>';
          } else if (bef) {
            out += '<span class="hist-note">' + esc(bef) + '</span>';
          }
          out += '</div>';
        }
      } else if (notes.length > 0) {
        for (var j = 0; j < notes.length; j++) {
          out += '<div class="hist-diff-row hist-note">• ' + esc(notes[j]) + '</div>';
        }
      } else {
        out += '<div class="hist-diff-row hist-note">Зафиксировано обновление карточки</div>';
      }
      out += '</div></li>';
    }
    out += '</ul>';
    return out;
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

  // Build series & source indexes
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

  // Populate series dropdown STRICTLY A-Z (grouped into named-series A-Z & unnamed-series A-Z)
  var namedSerIdx = [];
  var unnamedSerIdx = [];
  var noSeriesIdx = -1;
  for (var i = 0; i < S.length; i++) {
    if (serCounts[i] <= 0) continue;
    if (S[i] === "Без серии") { noSeriesIdx = i; continue; }
    if (serNamed[i] > 0) namedSerIdx.push(i);
    else unnamedSerIdx.push(i);
  }
  namedSerIdx.sort(function(a, b) { return compareAlpha(S[a], S[b]); });
  unnamedSerIdx.sort(function(a, b) { return compareAlpha(S[a], S[b]); });

  var totalSerCount = namedSerIdx.length + unnamedSerIdx.length + (noSeriesIdx >= 0 ? 1 : 0);
  var serHtml = '<option value="">Все серии по алфавиту (' + totalSerCount + ')</option>';
  if (namedSerIdx.length > 0) {
    serHtml += '<optgroup label="Серии с именами — по алфавиту (A–Z)">';
    for (var i = 0; i < namedSerIdx.length; i++) {
      var si = namedSerIdx[i];
      serHtml += '<option value="' + si + '">' + esc(S[si]) + ' (' + serCounts[si] + ', имён: ' + serNamed[si] + ')</option>';
    }
    serHtml += '</optgroup>';
  }
  if (unnamedSerIdx.length > 0) {
    serHtml += '<optgroup label="Остальные серии без имён — по алфавиту (A–Z)">';
    for (var i = 0; i < unnamedSerIdx.length; i++) {
      var si = unnamedSerIdx[i];
      serHtml += '<option value="' + si + '">' + esc(S[si]) + ' (' + serCounts[si] + ')</option>';
    }
    serHtml += '</optgroup>';
  }
  if (noSeriesIdx >= 0) {
    serHtml += '<option value="' + noSeriesIdx + '">Без серии (' + serCounts[noSeriesIdx] + ')</option>';
  }
  seriesSelect.innerHTML = serHtml;

  // Populate source dropdown alphabetically / by count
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
    var sku = row[0], box = row[2], name = row[3], eanName = row[4], ser = S[row[5]], price = row[6], fl = row[7], m = row[8] || {};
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
    html += '<div class="dg-item"><span>SKU (нажми скопировать)</span><strong class="dg-copy" data-copy="' + sku + '">' + sku + ' · FU' + sku + '</strong></div>';
    if (ean13) html += '<div class="dg-item"><span>EAN-13 (копировать)</span><strong class="dg-copy" data-copy="' + esc(ean13) + '">' + esc(ean13) + '</strong></div>';
    if (box) html += '<div class="dg-item"><span>Коробка</span><strong>#' + esc(box) + '</strong></div>';
    if (price && price !== "—") html += '<div class="dg-item"><span>Цена US</span><strong>' + esc(price) + '</strong></div>';
    if (m.eu) {
      html += '<div class="dg-item"><span>Цена EU</span><strong>' + esc(m.eu[0] || "—") + '</strong></div>';
      html += '<div class="dg-item"><span>Статус EU</span><strong class="txt">' + esc(m.eu[1]) + '</strong></div>';
      if (m.eu[2]) html += '<div class="dg-item"><span>Старт продаж EU</span><strong>' + esc(m.eu[2]) + '</strong></div>';
    }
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
    html += '<a href="' + esc(pdp) + '" target="_blank" rel="noopener" class="drawer-link primary">' + ((fl & 64) ? 'Открыть на Funko' : 'Страница 404') + '</a>';
    html += '<a href="' + FUNKO_JSON + sku + '" target="_blank" rel="noopener" class="drawer-link">JSON US</a>';
    html += '<a href="' + FUNKO_JSON.replace("Sites-FunkoUS-Site/en_US", "Sites-FunkoEU-Site/en_GB") + sku + '" target="_blank" rel="noopener" class="drawer-link">JSON EU</a>';
    if (m.eu && m.eu[3]) html += '<a href="' + esc(m.eu[3]) + '" target="_blank" rel="noopener" class="drawer-link">Страница EU</a>';
    if (Array.isArray(m.el)) {
      for (var i = 0; i < m.el.length; i++) {
        html += '<a href="' + esc(m.el[i][1]) + '" target="_blank" rel="noopener" class="drawer-link">' + esc(m.el[i][0]) + '</a>';
      }
    }
    html += '</div>';

    var histArr = H[sku] || [];
    var histCnt = histArr.length;
    html += '<div class="drawer-hist-bar">';
    html += '<button type="button" class="hist-toggle-btn" data-toggle-hist="' + sku + '" aria-expanded="false">';
    html += '<span>История обновлений</span>';
    html += '<span class="hist-cnt' + (histCnt > 0 ? ' has-upd' : '') + '">' + histCnt + '</span>';
    html += '<span class="hist-arrow">▾</span>';
    html += '</button>';
    if (histCnt > 0) {
      html += '<span class="hist-ts">Посл.: ' + esc(formatKztFromMin(histArr[0][0])) + '</span>';
    }
    html += '</div>';
    html += '<div class="drawer-hist-body" data-hist-body="' + sku + '" hidden></div>';
    html += '</div>';
    return html;
  }

  function renderRowHtml(row, showSeriesInline, asFlatCard) {
    var sku = row[0], box = row[2], name = row[3], eanName = row[4], ser = S[row[5]], price = row[6], fl = row[7], m = row[8] || null;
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
    if (price && price !== "—") tags.push('<span class="tag tag-mute">' + (m && m.eu && m.eu[0] ? 'US ' : '') + esc(price) + '</span>');
    if (m && m.eu && m.eu[0]) tags.push('<span class="tag tag-mute">EU ' + esc(m.eu[0]) + '</span>');
    if (m && m.eu && m.eu[3]) tags.push('<span class="tag tag-live">Открыта в EU</span>');
    if (!name && eanName && m && m.sr && m.sr.length) {
      tags.push('<span class="tag tag-cobalt">' + esc(R[m.sr[0]]) + (m.sr.length > 1 ? ' +' + (m.sr.length - 1) : '') + '</span>');
    }

    var boxHtml = box ? '<span class="row-box-pill">#' + esc(box) + '</span>' : '<span class="row-box-pill muted">б/н</span>';
    var titleHtml = title
      ? '<strong>' + esc(title) + '</strong>' + (kindLbl ? ' <span class="item-kind">' + esc(kindLbl) + '</span>' : '')
      : '<span class="unnamed-lbl">Скрытая 404 (имя не раскрыто)</span>';
    var serSub = showSeriesInline ? '<div class="row-series-sub">' + esc(ser) + '</div>' : '';

    var wrapTag = asFlatCard ? 'div' : 'li';
    var wrapCls = asFlatCard ? 'flat-card leak-item' : 'leak-item';
    var html = '<' + wrapTag + ' class="' + wrapCls + '" data-sku="' + sku + '">';
    html += '<div class="leak-row' + (hasThumb ? ' has-thumb' : '') + '" data-toggle-sku="' + sku + '">';
    if (hasThumb) {
      html += '<img class="row-thumb" src="' + esc(thumbUrl(imgs[0], 110)) + '" alt="" loading="lazy" />';
    }
    html += '<div class="item-main"><div class="row-title-line">' + boxHtml + '<span>' + titleHtml + '</span></div>' + (tags.length ? '<div class="row-tags">' + tags.join('') + '</div>' : '') + serSub + '</div>';
    html += '<div class="item-sku-col"><span class="item-sku">' + sku + '</span><span class="row-caret">' + (openSku === sku ? '▲' : '▾') + '</span></div>';
    html += '</div>';
    if (openSku === sku) html += renderDrawerHtml(row);
    html += '</' + wrapTag + '>';
    return html;
  }

  function renderAlphaBar(groups) {
    var sortMode = sortSelect.value;
    if (sortMode !== "grouped_alpha" && sortMode !== "grouped_rich") {
      alphaBar.style.display = "none";
      return;
    }
    var avail = {};
    for (var i = 0; i < groups.length; i++) {
      var b = seriesLetterBucket(groups[i].name);
      avail[b] = (avail[b] || 0) + 1;
    }
    var letters = ["", "A","B","C","D","E","F","G","H","I","J","K","L","M","N","O","P","Q","R","S","T","U","V","W","X","Y","Z","0-9"];
    var out = [];
    for (var i = 0; i < letters.length; i++) {
      var L = letters[i];
      var lbl = L === "" ? "Все" : L;
      var has = L === "" || avail[L] > 0;
      out.push('<button type="button" class="alpha-btn' + (activeLetter === L ? ' active' : '') + (!has ? ' disabled' : '') + '" data-letter="' + L + '">' + lbl + '</button>');
    }
    alphaBar.innerHTML = out.join("");
    alphaBar.style.display = "flex";
  }

  function updateExtraBadge() {
    var n = 0;
    if (seriesSelect.value !== "") n++;
    if (sourceSelect.value !== "") n++;
    if (sortSelect.value !== "grouped_alpha") n++;
    if (activeLetter !== "") n++;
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

    var baseMatched = [];
    for (var i = 0; i < D.length; i++) {
      var row = D[i];
      if (!matchesTab(row[7])) continue;
      if (serVal !== -1 && row[5] !== serVal) continue;
      if (srcVal !== -1) {
        var m = row[8];
        if (!m || !m.sr || m.sr.indexOf(srcVal) === -1) continue;
      }
      if (q && SEARCH[i].indexOf(q) === -1) continue;
      baseMatched.push(row);
    }

    var isGrouped = sortMode === "grouped_alpha" || sortMode === "grouped_rich";
    var matched = baseMatched;

    if (isGrouped) {
      var allGroupsMap = new Map();
      for (var i = 0; i < baseMatched.length; i++) {
        var row = baseMatched[i];
        var si = row[5];
        var g = allGroupsMap.get(si);
        if (!g) {
          g = { si: si, name: S[si], photos: 0, named: 0, items: [] };
          allGroupsMap.set(si, g);
        }
        if (row[7] & 1) g.photos++;
        if (row[7] & 2) g.named++;
        g.items.push(row);
      }
      var allGroups = Array.from(allGroupsMap.values());
      renderAlphaBar(allGroups);

      var groups = activeLetter
        ? allGroups.filter(function(g) { return seriesLetterBucket(g.name) === activeLetter; })
        : allGroups;

      if (sortMode === "grouped_alpha") {
        groups.sort(function(a, b) { return compareAlpha(a.name, b.name); });
      } else {
        groups.sort(function(a, b) {
          if (a.name === "Без серии") return 1;
          if (b.name === "Без серии") return -1;
          if (b.photos !== a.photos) return b.photos - a.photos;
          if (b.named !== a.named) return b.named - a.named;
          return compareAlpha(a.name, b.name);
        });
      }

      var totalItemsInGroups = 0;
      for (var i = 0; i < groups.length; i++) totalItemsInGroups += groups[i].items.length;
      lastMatched = new Array(totalItemsInGroups);

      catalogTitle.textContent = (TAB_TITLES[activeTab] || "Каталог 404") + (activeLetter ? " · буква «" + activeLetter + "»" : "");
      catalogTotal.textContent = totalItemsInGroups + " шт. (" + groups.length + " серий)";

      if (groups.length === 0) {
        catalogGrid.innerHTML = "";
        emptyFilter.style.display = "block";
        pager.style.display = "none";
        shownInfo.innerHTML = "Найдено: <strong>0</strong>";
        return;
      }
      emptyFilter.style.display = "none";
      catalogGrid.className = "series-grid";

      var shownCount = 0;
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
        var take = serVal !== -1 ? g.items.length : Math.min(g.items.length, Math.max(15, pageLimit - shownCount));
        var rowsHtml = [];
        for (var j = 0; j < take; j++) rowsHtml.push(renderRowHtml(g.items[j], false, false));
        shownCount += take;
        var extraInGrp = g.items.length - take;
        var serMetaHtml = '<span class="series-head-meta">';
        if (g.photos > 0) serMetaHtml += '<span class="series-sub-cnt">фото: ' + g.photos + '</span>';
        if (g.named > 0 && g.named < g.items.length) serMetaHtml += '<span class="series-sub-cnt">имён: ' + g.named + '</span>';
        serMetaHtml += '<span class="series-cnt">' + g.items.length + ' шт.</span></span>';
        out.push(
          '<div class="series-group">' +
            '<div class="series-head"><h3>' + esc(g.name) + '</h3>' + serMetaHtml + '</div>' +
            '<ul class="leak-list">' + rowsHtml.join("") + '</ul>' +
            (extraInGrp > 0 ? '<div class="more-in-ser"><span>Ещё ' + extraInGrp + ' в этой серии</span><button type="button" class="more-ser-btn" data-open-series="' + g.si + '">Открыть всю серию</button></div>' : '') +
          '</div>'
        );
      }
      catalogGrid.innerHTML = out.join("");

      var remaining = totalItemsInGroups - shownCount;
      shownInfo.innerHTML = "Показано: <strong>" + shownCount + "</strong> из <strong>" + totalItemsInGroups + "</strong>";
      if (remaining > 0) {
        pager.style.display = "flex";
        loadMoreBtn.textContent = "Показать ещё (+150, осталось " + remaining + ")";
        showAllBtn.style.display = remaining <= 1200 ? "inline-block" : "none";
        showAllBtn.textContent = "Показать все (" + totalItemsInGroups + ")";
      } else {
        pager.style.display = "none";
      }
      return;
    }

    // Flat sorted modes
    alphaBar.style.display = "none";
    lastMatched = matched;
    catalogTitle.textContent = TAB_TITLES[activeTab] || "Каталог 404";
    catalogTotal.textContent = matched.length + " шт.";

    if (matched.length === 0) {
      catalogGrid.innerHTML = "";
      emptyFilter.style.display = "block";
      pager.style.display = "none";
      shownInfo.innerHTML = "Найдено: <strong>0</strong>";
      return;
    }
    emptyFilter.style.display = "none";
    catalogGrid.className = "series-grid flat-mode";

    var sorted = matched.slice();
    sorted.sort(function(a, b) {
      if (sortMode === "recent_upd") {
        var la = (a[8] && a[8].lu) || 0;
        var lb = (b[8] && b[8].lu) || 0;
        if (lb !== la) return lb - la;
        return b[0] - a[0];
      }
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
      var pa = a[7] & 1 ? 1 : 0, pb = b[7] & 1 ? 1 : 0;
      if (pb !== pa) return pb - pa;
      var na = a[7] & 2 ? 1 : 0, nb = b[7] & 2 ? 1 : 0;
      if (nb !== na) return nb - na;
      return b[0] - a[0];
    });
    var take = Math.min(sorted.length, pageLimit);
    var rowsHtml = [];
    for (var i = 0; i < take; i++) rowsHtml.push(renderRowHtml(sorted[i], true, true));
    catalogGrid.innerHTML = rowsHtml.join("");

    var remaining = sorted.length - take;
    shownInfo.innerHTML = "Показано: <strong>" + take + "</strong> из <strong>" + sorted.length + "</strong>";
    if (remaining > 0) {
      pager.style.display = "flex";
      loadMoreBtn.textContent = "Показать ещё (+150, осталось " + remaining + ")";
      showAllBtn.style.display = remaining <= 1200 ? "inline-block" : "none";
      showAllBtn.textContent = "Показать все (" + sorted.length + ")";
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
    activeLetter = "";
    openSku = 0;
    computeAndRender(true);
  });

  alphaBar.addEventListener("click", function(e) {
    var btn = e.target.closest(".alpha-btn");
    if (!btn || btn.classList.contains("disabled")) return;
    activeLetter = btn.getAttribute("data-letter") || "";
    computeAndRender(true);
  });

  var searchTimer = null;
  searchInput.addEventListener("input", function() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function() { activeLetter = ""; computeAndRender(true); }, 110);
  });
  searchClear.addEventListener("click", function() {
    searchInput.value = "";
    computeAndRender(true);
    searchInput.focus();
  });
  seriesSelect.addEventListener("change", function() { activeLetter = ""; computeAndRender(true); });
  sourceSelect.addEventListener("change", function() { activeLetter = ""; computeAndRender(true); });
  sortSelect.addEventListener("change", function() { activeLetter = ""; computeAndRender(true); });
  filterToggle.addEventListener("click", function() { extraFilters.classList.toggle("open"); });

  resetBtn.addEventListener("click", function() {
    searchInput.value = "";
    seriesSelect.value = "";
    sourceSelect.value = "";
    sortSelect.value = "grouped_alpha";
    activeLetter = "";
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

  catalogGrid.addEventListener("click", function(e) {
    var histBtn = e.target.closest("[data-toggle-hist]");
    if (histBtn) {
      e.stopPropagation();
      var hSku = Number(histBtn.getAttribute("data-toggle-hist"));
      var drawer = histBtn.closest(".detail-drawer");
      var bodyEl = drawer ? drawer.querySelector('[data-hist-body="' + hSku + '"]') : null;
      if (!bodyEl) return;
      var willOpen = bodyEl.hasAttribute("hidden");
      if (willOpen) {
        if (!bodyEl.getAttribute("data-rendered")) {
          var hItem = BY_SKU.get(hSku);
          if (hItem) bodyEl.innerHTML = renderCardHistoryHtml(hItem);
          bodyEl.setAttribute("data-rendered", "1");
        }
        bodyEl.removeAttribute("hidden");
        histBtn.setAttribute("aria-expanded", "true");
        var arrEl = histBtn.querySelector(".hist-arrow");
        if (arrEl) arrEl.textContent = "▲";
      } else {
        bodyEl.setAttribute("hidden", "");
        histBtn.setAttribute("aria-expanded", "false");
        var arrEl = histBtn.querySelector(".hist-arrow");
        if (arrEl) arrEl.textContent = "▾";
      }
      return;
    }
    var copyEl = e.target.closest("[data-copy]");
    if (copyEl) {
      e.stopPropagation();
      var val = copyEl.getAttribute("data-copy");
      if (navigator.clipboard && val) {
        navigator.clipboard.writeText(val).then(function() { showToast("Скопировано: " + val); }).catch(function() {});
      }
      return;
    }
    var openSerBtn = e.target.closest("[data-open-series]");
    if (openSerBtn) {
      seriesSelect.value = openSerBtn.getAttribute("data-open-series");
      activeLetter = "";
      computeAndRender(true);
      document.getElementById("catalog").scrollIntoView({ behavior: "smooth" });
      return;
    }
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
    var caret = rowEl.querySelector(".row-caret");
    if (existingDrawer) {
      existingDrawer.remove();
      if (caret) caret.textContent = "▾";
      openSku = 0;
      return;
    }
    var prev = catalogGrid.querySelector(".detail-drawer");
    if (prev) {
      var prevRow = prev.parentElement ? prev.parentElement.querySelector(".row-caret") : null;
      if (prevRow) prevRow.textContent = "▾";
      prev.remove();
    }
    var item = BY_SKU.get(sku);
    if (item) {
      openSku = sku;
      if (caret) caret.textContent = "▲";
      li.insertAdjacentHTML("beforeend", renderDrawerHtml(item));
    }
  });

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
      activeLetter = "";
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
      activeLetter = "";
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
  window.addEventListener("scroll", function() {
    topFab.classList.toggle("show", window.scrollY > 450);
  }, { passive: true });
  topFab.addEventListener("click", function() { window.scrollTo({ top: 0, behavior: "smooth" }); });

  setTab(activeTab);
  computeAndRender(true);
})();
</script>
</body>
</html>`;

  const filename = `${sliceMeta.filePrefix}_${formatKztFilenameStamp()}.html`;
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
    unnamed: unnamedCount,
    withHistory: withHistoryCount
  };

  const captionLines = [
    `<b>${escHtml(sliceMeta.tgTitle)}</b>`,
    `Актуальность: <b>${escHtml(updatedAtStr)}</b>`,
    `Позиций в файле: <b>${active404}</b> (диапазон ${escHtml(rangeStr)}${onlyFilter === "all" ? ` · вышли на сайт: ${wentLiveCount}` : ""})`,
    `• С именем: <b>${namedCount}</b> (по 12 базам EAN: ${eanDecodedCount}) · С фото: <b>${photoCount}</b>`,
    `• Лимитки (LE): <b>${limitedCount}</b> (${limitedNamedCount} с именем) · С датой ETA: <b>${etaCount}</b>`,
    `• Chase: <b>${chaseCount}</b> · Glow: <b>${glowCount}</b> · Flocked: <b>${flockedCount}</b> · С историей: <b>${withHistoryCount}</b>`,
    "",
    "<i>Открой прикреплённый HTML-файл на телефоне или ПК: светлая/тёмная тема, карточки серий по алфавиту A–Z, фильтры, фото и скрытая кнопка «История обновлений» внутри каждой карточки.</i>"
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
  const historyJsonPath = path.join(dataDir, "history.json");
  const outGzPath = path.join(dataDir, "full-db.html.gz");
  const outMetaPath = path.join(dataDir, "full-db-meta.json");

  if (!fs.existsSync(stateGzPath)) {
    console.error("[FULL-DB] state.json.gz not found at " + stateGzPath);
    process.exit(1);
  }

  const stateData = JSON.parse(zlib.gunzipSync(fs.readFileSync(stateGzPath)).toString("utf8"));
  let historyEvents = [];
  if (fs.existsSync(historyJsonPath)) {
    try {
      const hParsed = JSON.parse(fs.readFileSync(historyJsonPath, "utf8"));
      if (Array.isArray(hParsed?.events)) historyEvents = hParsed.events;
    } catch (e) {
      console.warn("[FULL-DB] Could not parse history.json:", e.message);
    }
  }
  const pkg = buildFullDbHtmlPackage(stateData, { initialTab: "all", onlyFilter: "all", historyEvents });
  if (!pkg.hasItems) {
    console.log("[FULL-DB] No active 404 items; skipping snapshot.");
    process.exit(0);
  }

  const gzBuf = zlib.gzipSync(Buffer.from(pkg.html, "utf8"), { level: 9 });
  fs.writeFileSync(outGzPath, gzBuf);

  // Build dedicated lightweight filtered HTML snapshots for /db_named, /db_photos, /db_le
  const variantsMeta = {
    all: {
      file: "full-db.html.gz",
      filename: pkg.filename,
      htmlBytes: Buffer.byteLength(pkg.html, "utf8"),
      gzBytes: gzBuf.length,
      counts: pkg.counts,
      captionHtml: pkg.captionHtml
    }
  };
  const sliceSpecs = [
    { key: "named", file: "db-named.html.gz" },
    { key: "photos", file: "db-photos.html.gz" },
    { key: "limited", file: "db-le.html.gz" }
  ];
  for (const sp of sliceSpecs) {
    const spPkg = buildFullDbHtmlPackage(stateData, { onlyFilter: sp.key, historyEvents });
    if (!spPkg.hasItems) continue;
    const spGz = zlib.gzipSync(Buffer.from(spPkg.html, "utf8"), { level: 9 });
    fs.writeFileSync(path.join(dataDir, sp.file), spGz);
    variantsMeta[sp.key] = {
      file: sp.file,
      filename: spPkg.filename,
      htmlBytes: Buffer.byteLength(spPkg.html, "utf8"),
      gzBytes: spGz.length,
      counts: spPkg.counts,
      captionHtml: spPkg.captionHtml
    };
    console.log(
      `[FULL-DB] Built ${sp.file} (${(spGz.length / 1024).toFixed(1)} KB gz / ${(Buffer.byteLength(spPkg.html, "utf8") / 1024).toFixed(1)} KB html) | items=${spPkg.counts.active404}`
    );
  }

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
        captionHtml: pkg.captionHtml,
        variants: variantsMeta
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
