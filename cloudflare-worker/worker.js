// Cloudflare Worker untuk Bot Telegram Screener Saham IDX & US
// Fitur lengkap:
// - Menu Gaya Trading (Teknikal 1-klik, Template Pak Purbaya 4-indikator custom,
//   Fundamental/Value/Dividen, Hybrid, dan Custom Indikator Bebas)
// - Membaca cache snapshot harian (< 1 detik) & profil bisnis on-demand saat klik Detail
// - Link otomatis ke Stockbit (IDX) dan TradingView (US) + Cek Berita Saham
//
// Secrets/Variables di Cloudflare Worker Settings -> Variables and Secrets:
// - TELEGRAM_TOKEN   : Token bot dari @BotFather
// - ALLOWED_CHAT_ID  : Chat ID Telegram Anda
// - GITHUB_TOKEN     : Fine-grained PAT (Contents: Read-only, Actions: Read and write)
// - GITHUB_REPO      : contoh "adamaja29/stock-screener-bot"

const INDICATOR_KEYS = ["ma_pullback", "rsi_oversold", "volume_spike", "open_low"];
const INDICATOR_LABELS = {
  ma_pullback: "MA Pullback",
  rsi_oversold: "RSI Oversold (<35)",
  volume_spike: "Volume Spike (>1.5x)",
  open_low: "Open = Low (Langsung Naik)",
};

const PURBAYA_KEYS = ["ma5_20", "bb_safe", "dmi_adx", "rsi_stoch"];
const PURBAYA_LABELS = {
  ma5_20: "MA5 & MA20 (Close > MA5 & MA20)",
  bb_safe: "Bollinger Bands (Belum Kemahalan)",
  dmi_adx: "DMI/ADX (DI+ > DI- & ADX ≥ 25)",
  rsi_stoch: "RSI/StochRSI Oversold (≤35 / ≤30)",
};

const PRESET_DEFS = {
  sd: {
    name: "📉 Swing Diskon",
    cat: "tech",
    desc: "MA Pullback (di bawah ≥3 MA & Close < SMA21) + Turun H-1",
  },
  sr: {
    name: "🔄 Swing Rebound",
    cat: "tech",
    desc: "Masih di bawah ≥3 MA & SMA21, tapi hari ini mulai berbalik naik (Naik H-1)",
  },
  up: {
    name: "📈 Uptrend Pullback",
    cat: "tech",
    desc: "Tren besar masih naik (Close > SMA200), sedang diskon di bawah SMA21 & Turun H-1",
  },
  bo: {
    name: "🚀 Breakout 20h",
    cat: "tech",
    desc: "Harga menembus tertinggi 20 hari terakhir + Volume > 1,5x + Naik H-1",
  },
  val: {
    name: "💎 Value (Murah & Sehat)",
    cat: "fund",
    desc: "PER < 15x, PBV < 1,5x, dan ROE ≥ 10%",
  },
  div: {
    name: "💰 Dividen ≥ 5%",
    cat: "fund",
    desc: "Dividend Yield ≥ 5% dan perusahaan untung (ROE ≥ 10%)",
  },
  hyb: {
    name: "⭐ Hybrid: Bagus + Diskon",
    cat: "fund",
    desc: "Fundamental sehat (ROE ≥ 10%, PER < 20x) + lagi diskon (di bawah ≥3 MA & SMA21)",
  },
  top: {
    name: "📋 Semua Saham Terkuat",
    cat: "top",
    desc: "Semua saham diurutkan dari skor kecenderungan arah & momentum tertinggi",
  },
};

const SECTOR_LIST = [
  { code: "1", name: "Energi", short: "Energi", icon: "⚡" },
  { code: "2", name: "Bahan Baku & Tambang", short: "Tambang/Bahan", icon: "⛏️" },
  { code: "3", name: "Jasa Keuangan", short: "Keuangan/Bank", icon: "🏦" },
  { code: "4", name: "Industri", short: "Industri", icon: "🏭" },
  { code: "5", name: "Konsumsi Primer", short: "Konsumsi Primer", icon: "🛒" },
  { code: "6", name: "Konsumsi Siklikal", short: "Konsumsi Siklikal", icon: "🛍️" },
  { code: "7", name: "Properti & Real Estat", short: "Properti", icon: "🏢" },
  { code: "8", name: "Teknologi", short: "Teknologi", icon: "💻" },
  { code: "9", name: "Telekomunikasi & Media", short: "Telko & Media", icon: "📡" },
  { code: "A", name: "Kesehatan", short: "Kesehatan", icon: "🏥" },
  { code: "B", name: "Utilitas", short: "Utilitas", icon: "🔌" },
];
const SECTOR_BY_CODE = Object.fromEntries(SECTOR_LIST.map((s) => [s.code, s]));
const SECTOR_NAME_TO_CODE = Object.fromEntries(SECTOR_LIST.map((s) => [s.name, s.code]));

function formatSectorFilterLabel(secCode) {
  const sec = SECTOR_BY_CODE[secCode];
  return sec ? `${sec.icon} ${sec.short}` : "Semua sektor";
}

function formatSectorFullName(secCode) {
  const sec = SECTOR_BY_CODE[secCode];
  return sec ? `${sec.icon} ${sec.name}` : "🌐 Semua sektor";
}

function resolveStockSectorCode(stock, profiles = null) {
  if (!stock) return "";
  if (stock.sc && SECTOR_BY_CODE[stock.sc]) return stock.sc;
  const secName = profiles?.[stock.s]?.sec;
  return secName && SECTOR_NAME_TO_CODE[secName] ? SECTOR_NAME_TO_CODE[secName] : "";
}

const PRICE_CODES = ["0", "1", "2", "3"];
const VALID_STREAKS = new Set(["0", "d1", "d2", "d3", "u1", "u2", "u3"]);
const PAGE_SIZE = 10;

const HARI_ID = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
const BULAN_ID = [
  "",
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

const SNAPSHOT_CACHE = new Map();
const SNAPSHOT_TTL_MS = 60 * 1000;
const PROFILE_CACHE = new Map();
const PROFILE_TTL_MS = 5 * 60 * 1000;

// ============================================================================
// HELPER FORMAT & STATE
// ============================================================================

function normalizeStreakCode(raw) {
  const s = String(raw || "d1").toLowerCase();
  if (VALID_STREAKS.has(s)) return s;
  if (s === "1" || s === "2" || s === "3") return `d${s}`;
  return "d1";
}

function decodeFlags(lbStr) {
  const s = String(lbStr || "000").padEnd(3, "0");
  const liq = s[0] === "1" ? "1" : "0";
  const bias = s[1] === "1" ? "1" : "0";
  const secCode = SECTOR_BY_CODE[s[2]] ? s[2] : "0";
  const suffix = secCode === "0" ? "" : secCode;
  return {
    lb: `${liq}${bias}${suffix}`,
    liqOnly: liq === "1",
    biasOnly: bias === "1",
    secCode,
    toggleLiqLb: `${liq === "1" ? "0" : "1"}${bias}${suffix}`,
    toggleBiasLb: `${liq}${bias === "1" ? "0" : "1"}${suffix}`,
    withSec: (newSec) =>
      !newSec || newSec === "0" || !SECTOR_BY_CODE[newSec]
        ? `${liq}${bias}`
        : `${liq}${bias}${newSec}`,
  };
}

function normalizePriceCode(raw) {
  const s = String(raw || "0");
  return PRICE_CODES.includes(s) ? s : "0";
}

function decodeCustomState(mask, modeChar, streakRaw, priceRaw, lbRaw) {
  const bits = (mask || "1000").padEnd(4, "0").slice(0, 4);
  const selected = INDICATOR_KEYS.filter((_, idx) => bits[idx] === "1");
  const mode = modeChar === "O" ? "OR" : "AND";
  const streakCode = normalizeStreakCode(streakRaw);
  const streakDir =
    streakCode === "0" ? "off" : streakCode.startsWith("u") ? "up" : "down";
  const streakMin = streakCode === "0" ? 0 : Number(streakCode.slice(1));
  const priceCode = normalizePriceCode(priceRaw);
  const flags = decodeFlags(lbRaw);
  return {
    bits,
    selected,
    mode,
    modeChar: mode === "OR" ? "O" : "A",
    streakCode,
    streakDir,
    streakMin,
    priceCode,
    ...flags,
  };
}

function decodePurbayaState(mask, modeChar, priceRaw, lbRaw) {
  const bits = (mask || "1110").padEnd(4, "0").slice(0, 4);
  const selected = PURBAYA_KEYS.filter((_, idx) => bits[idx] === "1");
  const mode = modeChar === "O" ? "OR" : "AND";
  const priceCode = normalizePriceCode(priceRaw);
  const flags = decodeFlags(lbRaw);
  return {
    bits,
    selected,
    mode,
    modeChar: mode === "OR" ? "O" : "A",
    priceCode,
    ...flags,
  };
}

function toggleBit(bits, index) {
  const arr = bits.split("");
  arr[index] = arr[index] === "1" ? "0" : "1";
  return arr.join("");
}

function nextDirectionStreak(currentCode, targetPrefix) {
  if (currentCode.startsWith(targetPrefix)) {
    const n = Number(currentCode.slice(1));
    return `${targetPrefix}${n >= 3 ? 1 : n + 1}`;
  }
  return `${targetPrefix}1`;
}

function nextPriceCode(cur) {
  const idx = PRICE_CODES.indexOf(normalizePriceCode(cur));
  return PRICE_CODES[(idx + 1) % PRICE_CODES.length];
}

function matchesPriceRange(close, priceCode) {
  const c = Number(close);
  if (priceCode === "1") return c > 0 && c <= 100;
  if (priceCode === "2") return c > 100 && c <= 500;
  if (priceCode === "3") return c > 500 && c <= 1000;
  return true;
}

function formatStreakLabel(streakCode) {
  if (streakCode === "0") return "Nonaktif (bebas naik/turun)";
  const n = streakCode.slice(1);
  if (streakCode.startsWith("u")) return `Naik H-${n} (≥${n} hari beruntun)`;
  return `Turun H-${n} (≥${n} hari beruntun)`;
}

function formatStreakText(ds, us) {
  if (ds > 0) return `turun ${ds} hari`;
  if (us > 0) return `naik ${us} hari`;
  return "tetap";
}

function formatNumId(value, decimals = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "-";
  const fixed = n.toFixed(decimals);
  const [intPart, decPart] = fixed.split(".");
  const withDots = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return decPart !== undefined ? `${withDots},${decPart}` : withDots;
}

function formatPriceId(price, currency) {
  if (price === null || price === undefined || !Number.isFinite(Number(price))) return "-";
  if (currency === "Rp") return `Rp ${formatNumId(price, 0)}`;
  return `${currency}${formatNumId(price, 2)}`;
}

function formatShortPrice(price, currency) {
  if (price === null || price === undefined || !Number.isFinite(Number(price))) return "-";
  if (currency === "Rp") return formatNumId(price, 0);
  return `${currency}${formatNumId(price, 2)}`;
}

function formatMarketCap(mc, currency) {
  const n = Number(mc);
  if (!n || !Number.isFinite(n)) return "-";
  if (currency === "Rp") {
    if (n >= 1e12) return `Rp ${formatNumId(n / 1e12, 1)} T`;
    if (n >= 1e9) return `Rp ${formatNumId(n / 1e9, 0)} M`;
    return `Rp ${formatNumId(n / 1e6, 0)} Jt`;
  }
  if (n >= 1e12) return `$${formatNumId(n / 1e12, 2)} T`;
  if (n >= 1e9) return `$${formatNumId(n / 1e9, 1)} B`;
  return `$${formatNumId(n / 1e6, 0)} M`;
}

function formatDateId(dateStr) {
  if (!dateStr || dateStr.length < 10) return dateStr || "-";
  const [y, m, d] = dateStr.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${HARI_ID[dt.getUTCDay()]}, ${d} ${BULAN_ID[m]} ${y}`;
}

function stockChartUrl(shortCode, market) {
  return market === "idx"
    ? `https://stockbit.com/symbol/${encodeURIComponent(shortCode)}`
    : `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(shortCode)}`;
}

function formatPriceFilterLabel(market, priceCode) {
  const code = normalizePriceCode(priceCode);
  if (code === "0") return "Semua harga";
  const curr = market === "us" ? "$" : "Rp ";
  if (code === "1") return `${curr}0–100`;
  if (code === "2") return `${curr}100–500`;
  return `${curr}500–1.000`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ============================================================================
// FETCH SNAPSHOT & PROFIL ON-DEMAND
// ============================================================================

async function fetchGithubRawJson(env, repoPath, ref = "main") {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${repoPath}?ref=${encodeURIComponent(ref)}`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github.raw",
      "User-Agent": "stock-screener-telegram-worker",
    },
  });
  if (!resp.ok) {
    throw new Error(`Gagal membaca ${repoPath} (HTTP ${resp.status}).`);
  }
  return resp.json();
}

async function fetchLiveCache(env, mode) {
  return fetchGithubRawJson(env, `live_${mode}.json`, "live-cache");
}

async function fetchSnapshot(env, market) {
  const key = market === "us" ? "us" : "idx";
  const cached = SNAPSHOT_CACHE.get(key);
  if (cached && Date.now() - cached.ts < SNAPSHOT_TTL_MS) return cached.data;
  const data = await fetchGithubRawJson(env, `cache/snapshot_${key}.json`);
  SNAPSHOT_CACHE.set(key, { ts: Date.now(), data });
  return data;
}

async function fetchProfiles(env, market) {
  const key = market === "us" ? "us" : "idx";
  const cached = PROFILE_CACHE.get(key);
  if (cached && Date.now() - cached.ts < PROFILE_TTL_MS) return cached.data;
  try {
    const data = await fetchGithubRawJson(env, `cache/profiles_${key}.json`);
    PROFILE_CACHE.set(key, { ts: Date.now(), data });
    return data;
  } catch {
    return {};
  }
}

async function fetchSnapshotWithSectors(env, market) {
  const snapshot = await fetchSnapshot(env, market);
  const hasEmbeddedSectors = (snapshot.stocks || []).some((s) => s.sc !== undefined);
  const profiles = hasEmbeddedSectors ? null : await fetchProfiles(env, market);
  return { snapshot, profiles };
}

// ============================================================================
// EVALUASI PRESET, PAK PURBAYA, & CUSTOM
// ============================================================================

function computeBaseScore(stock, activeStreak) {
  const close = Number(stock.c);
  const sma21 = Number(stock.m21);
  const distSma21Pct = sma21 > 0 ? ((close - sma21) / sma21) * 100.0 : 0;
  let score = Math.min(Math.max(0, -distSma21Pct), 15.0) * 2.0;
  if (stock.rsi !== null && stock.rsi !== undefined) {
    score += Math.max(0, 50.0 - Number(stock.rsi)) * 0.8;
  }
  if (stock.vr !== null && stock.vr !== undefined && Number(stock.vr) > 1.0) {
    score += Math.min(Number(stock.vr) - 1.0, 2.0) * 10.0;
  }
  score += Math.min(Math.max(activeStreak, 0), 5) * 3.0;
  return Math.round(score * 100) / 100;
}

function computeBiasAnalysis(stock) {
  const close = Number(stock.c);
  const m5 = Number(stock.m5 || 0);
  const m20 = Number(stock.m20 || 0);
  const m21 = Number(stock.m21 || 0);
  const m200 = Number(stock.m200 || 0);
  const bbu = Number(stock.bbu || 0);

  let biasScore = 50;
  const reasons = [];

  if (m5 > 0 && m20 > 0) {
    if (close > m5 && close > m20) {
      biasScore += 12;
      reasons.push("di atas MA5 & MA20");
    } else if (close < m21) {
      reasons.push("di bawah SMA 21 (area diskon)");
    }
  }
  if (m200 > 0) {
    if (close > m200) {
      biasScore += 10;
      reasons.push("tren besar naik (>MA200)");
    } else {
      biasScore -= 8;
    }
  }
  if (stock.dip !== null && stock.dim !== null && stock.adx !== null) {
    const dip = Number(stock.dip);
    const dim = Number(stock.dim);
    const adx = Number(stock.adx);
    if (dip > dim && adx >= 20) {
      biasScore += adx >= 25 ? 12 : 6;
      reasons.push("DI+ > DI-");
    } else if (dim > dip && adx >= 25) {
      biasScore -= 12;
      reasons.push("tekanan jual kuat (DI- > DI+)");
    }
  }
  if (bbu > 0) {
    if (close >= bbu) {
      biasScore -= 10;
      reasons.push("menyentuh BB Atas (rawan koreksi)");
    } else {
      biasScore += 4;
    }
  }
  if (stock.rsi !== null && stock.rsi !== undefined) {
    const rsi = Number(stock.rsi);
    if (rsi <= 35) {
      biasScore += 8;
      reasons.push(`RSI ${formatNumId(rsi, 0)} jenuh jual`);
    } else if (rsi >= 75) {
      biasScore -= 8;
      reasons.push(`RSI ${formatNumId(rsi, 0)} jenuh beli`);
    }
  }
  if (
    stock.vr !== null &&
    stock.vr !== undefined &&
    Number(stock.vr) > 1.5 &&
    Number(stock.us || 0) > 0
  ) {
    biasScore += 8;
    reasons.push("volume ramai saat naik");
  }
  if (stock.hwr !== null && stock.hwr !== undefined && Number(stock.hn || 0) >= 5) {
    const wr = Number(stock.hwr);
    if (wr >= 60) {
      biasScore += 8;
      reasons.push(`riwayat ${formatNumId(wr, 0)}% naik`);
    } else if (wr <= 40) {
      biasScore -= 8;
      reasons.push(`riwayat hanya ${formatNumId(wr, 0)}% naik`);
    }
  }

  biasScore = Math.max(5, Math.min(95, Math.round(biasScore)));
  let biasLabel = "Netral / Sideways";
  if (biasScore >= 68) biasLabel = "Cenderung Naik";
  else if (biasScore >= 56) biasLabel = close < m21 ? "Berpeluang Rebound" : "Cenderung Positif";
  else if (biasScore <= 38) biasLabel = "Cenderung Turun / Hati-hati";
  else if (biasScore <= 46) biasLabel = "Cenderung Lemah";

  return {
    biasScore,
    biasLabel,
    reasons,
    isBullishOrRebound: biasScore >= 56,
  };
}

function evaluatePresetStock(stock, presetId, priceCode, flags, settings, profiles = null) {
  if (!stock) return null;
  if (flags.liqOnly && !stock.liq) return null;
  if (flags.secCode && flags.secCode !== "0" && resolveStockSectorCode(stock, profiles) !== flags.secCode) {
    return null;
  }
  const close = Number(stock.c);
  const sma21 = Number(stock.m21);
  if (!close || !sma21 || close <= 0 || sma21 <= 0) return null;
  if (!matchesPriceRange(close, priceCode)) return null;

  const bias = computeBiasAnalysis(stock);
  if (flags.biasOnly && !bias.isBullishOrRebound) return null;

  const ds = Number(stock.ds || 0);
  const us = Number(stock.us || 0);
  const mb = Number(stock.mb || 0);
  const sma200 = Number(stock.m200 || 0);
  const hi20 = Number(stock.hi20 || 0);
  const vr = stock.vr !== null && stock.vr !== undefined ? Number(stock.vr) : 0;
  const pe = stock.pe !== null && stock.pe !== undefined ? Number(stock.pe) : null;
  const pbv = stock.pbv !== null && stock.pbv !== undefined ? Number(stock.pbv) : null;
  const roe = stock.roe !== null && stock.roe !== undefined ? Number(stock.roe) : null;
  const dy = stock.dy !== null && stock.dy !== undefined ? Number(stock.dy) : null;

  const minMaAbove = Number(settings.min_ma_above ?? 3);
  const volMult = Number(settings.vol_multiplier ?? 1.5);
  const slPct = Number(settings.stop_loss_pct ?? 0.07);

  let ok = false;
  let score = 0;

  if (presetId === "sd") {
    ok = close < sma21 && mb >= minMaAbove && ds >= 1;
    score = computeBaseScore(stock, ds);
  } else if (presetId === "sr") {
    ok = close < sma21 && mb >= minMaAbove && us >= 1;
    score = computeBaseScore(stock, us);
  } else if (presetId === "up") {
    ok = sma200 > 0 && close > sma200 && close < sma21 && ds >= 1;
    score = computeBaseScore(stock, ds);
  } else if (presetId === "bo") {
    ok = hi20 > 0 && close >= hi20 && vr > volMult && us >= 1;
    score = (vr * 15) + (us * 5) + (((close - hi20) / hi20) * 100);
  } else if (presetId === "val") {
    ok = pe !== null && pe > 0 && pe < 15 && pbv !== null && pbv > 0 && pbv < 1.5 && roe !== null && roe >= 10;
    score = (roe || 0) + (15 - (pe || 15)) * 2 + (1.5 - (pbv || 1.5)) * 10;
  } else if (presetId === "div") {
    ok = dy !== null && dy >= 5 && roe !== null && roe >= 10;
    score = (dy || 0) * 4 + (roe || 0) * 0.5;
  } else if (presetId === "hyb") {
    ok = roe !== null && roe >= 10 && pe !== null && pe > 0 && pe < 20 && close < sma21 && mb >= minMaAbove;
    score = computeBaseScore(stock, ds) + (roe || 0) * 0.5;
  } else if (presetId === "top") {
    ok = true;
    const ch = Number(stock.ch || 0);
    score = bias.biasScore + Math.max(-10, Math.min(15, ch)) * 1.5 + Math.min(vr, 3) * 4;
  }

  if (!ok) return null;

  const tp = sma21;
  const tpPct = ((tp - close) / close) * 100.0;
  const sl = Math.max(0.01, close * (1.0 - slPct));

  return {
    ...stock,
    ds,
    us,
    tp,
    tpPct,
    sl,
    biasScore: bias.biasScore,
    biasLabel: bias.biasLabel,
    score: Math.round(score * 100) / 100,
  };
}

function evaluatePurbayaStock(stock, state, profiles = null) {
  if (!stock) return null;
  if (state.liqOnly && !stock.liq) return null;
  if (state.secCode && state.secCode !== "0" && resolveStockSectorCode(stock, profiles) !== state.secCode) {
    return null;
  }
  const close = Number(stock.c);
  if (!close || close <= 0) return null;
  if (!matchesPriceRange(close, state.priceCode)) return null;

  const bias = computeBiasAnalysis(stock);
  if (state.biasOnly && !bias.isBullishOrRebound) return null;

  const m5 = Number(stock.m5 || 0);
  const m20 = Number(stock.m20 || 0);
  const bbu = Number(stock.bbu || 0);
  const dip = stock.dip !== null && stock.dip !== undefined ? Number(stock.dip) : null;
  const dim = stock.dim !== null && stock.dim !== undefined ? Number(stock.dim) : null;
  const adx = stock.adx !== null && stock.adx !== undefined ? Number(stock.adx) : null;
  const rsi = stock.rsi !== null && stock.rsi !== undefined ? Number(stock.rsi) : null;
  const srsi = stock.srsi !== null && stock.srsi !== undefined ? Number(stock.srsi) : null;

  const checks = {
    ma5_20: m5 > 0 && m20 > 0 && close > m5 && close > m20,
    bb_safe: bbu > 0 && close < bbu,
    dmi_adx: dip !== null && dim !== null && adx !== null && dip > dim && adx >= 25,
    rsi_stoch: (rsi !== null && rsi <= 35) || (srsi !== null && srsi <= 30),
  };

  const triggered = state.selected.filter((k) => checks[k]);
  const passesAnd = state.selected.length > 0 && triggered.length === state.selected.length;
  const passesOr = triggered.length > 0;
  if (!passesAnd && !passesOr) return null;

  let score = triggered.length * 20;
  if (adx !== null) score += Math.min(adx, 50) * (stock.adx_u ? 1.2 : 0.8);
  if (dip !== null && dim !== null) score += Math.max(-10, Math.min(20, dip - dim));
  if (checks.bb_safe && bbu > 0) score += Math.min(10, ((bbu - close) / close) * 100);

  return {
    ...stock,
    checks,
    triggeredCount: triggered.length,
    passesAnd,
    passesOr,
    score: Math.round(score * 100) / 100,
  };
}

function isStockOpenLow(stock) {
  if (!stock) return false;
  if (stock.ol === true) return true;
  const o = Number(stock.o || 0);
  const l = Number(stock.l || 0);
  const c = Number(stock.c || 0);
  return o > 0 && l > 0 && Math.abs(o - l) <= Math.max(1e-6, o * 0.0005) && c >= o;
}

function evaluateCustomStock(stock, state, settings, profiles = null) {
  if (!stock) return null;
  if (state.liqOnly && !stock.liq) return null;
  if (state.secCode && state.secCode !== "0" && resolveStockSectorCode(stock, profiles) !== state.secCode) {
    return null;
  }

  const close = Number(stock.c);
  const sma21 = Number(stock.m21);
  if (!close || !sma21 || close <= 0 || sma21 <= 0) return null;

  if (!matchesPriceRange(close, state.priceCode)) return null;

  const bias = computeBiasAnalysis(stock);
  if (state.biasOnly && !bias.isBullishOrRebound) return null;

  const ds = Number(stock.ds || 0);
  const us = Number(stock.us || 0);
  if (state.streakDir === "down" && ds < state.streakMin) return null;
  if (state.streakDir === "up" && us < state.streakMin) return null;

  const minMaAbove = Number(settings.min_ma_above ?? 3);
  const rsiThreshold = Number(settings.rsi_threshold ?? 35);
  const volMult = Number(settings.vol_multiplier ?? 1.5);

  const checks = {
    ma_pullback: close < sma21 && Number(stock.mb) >= minMaAbove,
    rsi_oversold:
      stock.rsi !== null && stock.rsi !== undefined && Number(stock.rsi) < rsiThreshold,
    volume_spike:
      stock.vr !== null && stock.vr !== undefined && Number(stock.vr) > volMult,
    open_low: isStockOpenLow(stock),
  };

  const triggered = state.selected.filter((k) => checks[k]);
  const passesAnd = state.selected.length > 0 && triggered.length === state.selected.length;
  const passesOr = triggered.length > 0;
  if (!passesAnd && !passesOr) return null;

  const slPct = Number(settings.stop_loss_pct ?? 0.07);
  const tp = sma21;
  const tpPct = ((tp - close) / close) * 100.0;
  const sl = Math.max(0.01, close * (1.0 - slPct));

  const activeStreak =
    state.streakDir === "up" ? us : state.streakDir === "down" ? ds : Math.max(ds, us);
  let score = computeBaseScore(stock, activeStreak);
  if (checks.open_low && triggered.includes("open_low")) score += 15;

  return {
    ...stock,
    ds,
    us,
    tp,
    tpPct,
    sl,
    score: Math.round(score * 100) / 100,
    triggered,
    passesAnd,
    passesOr,
  };
}

// ============================================================================
// PEMBENTUK MENU & HASIL TAMPILAN TELEGRAM
// ============================================================================

const HOME_TEXT =
  "👋 <b>Screener Saham IDX &amp; US</b>\n\n" +
  "Pilih pasar untuk memilih gaya trading (Teknikal, Pak Purbaya, Fundamental, atau Custom), atau cek berita saham:";

const NEWS_PROMPT_IDX = "📰 [Berita IDX] Ketik kode saham Indonesia (contoh: BBCA):";
const NEWS_PROMPT_US = "📰 [Berita US] Ketik kode saham AS (contoh: AAPL):";

function buildHomeKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🇮🇩 Saham Indo (IDX)", callback_data: "hub:idx" },
        { text: "🇺🇸 Saham AS (US)", callback_data: "hub:us" },
      ],
      [{ text: "📰 Cek Berita Saham", callback_data: "news" }],
    ],
  };
}

function buildHubView(market) {
  const isIdx = market !== "us";
  const title = isIdx ? "🇮🇩 Saham Indo (IDX)" : "🇺🇸 Saham AS (US)";
  const liveSection = isIdx
    ? `\n\n<b>⚡ Live Intraday, BSJP &amp; Watchlist Pagi (IDX)</b>\n• Scan live Open = Low, Awal Sesi, BSJP Custom (jeda ±10–15 mnt), &amp; Watchlist Pagi`
    : "";
  const text =
    `🎯 <b>Pilih Gaya Trading — ${title}</b>\n\n` +
    `<b>🏭 Radar &amp; Analisis per Sektor</b>\n` +
    `• Lihat ranking kekuatan 11 sektor hari ini → pilih bidang usaha → pilih indikator analisa\n\n` +
    `<b>1️⃣ Teknikal (1 Klik)</b>\n` +
    `• <b>Swing Diskon</b> | <b>Swing Rebound</b> | <b>Uptrend Pullback</b> | <b>Breakout 20h</b>\n\n` +
    `<b>2️⃣ Template Pak Purbaya (Bisa Custom)</b>\n` +
    `• Kombinasi bebas 1–4 indikator: MA5/20, Bollinger, DMI/ADX, &amp; RSI/StochRSI\n\n` +
    `<b>3️⃣ Fundamental &amp; Hybrid (1 Klik)</b>\n` +
    `• <b>Value</b> (PER &lt; 15, PBV &lt; 1,5, ROE ≥ 10%) | <b>Dividen ≥ 5%</b> | <b>Hybrid</b>${liveSection}`;

  const keyboard = [
    [{ text: "🏭 Radar & Analisis per Sektor (11 Bidang)", callback_data: `sec:${market}` }],
    [
      { text: "📉 Swing Diskon", callback_data: `pr:${market}:sd:0:00:0` },
      { text: "🔄 Swing Rebound", callback_data: `pr:${market}:sr:0:00:0` },
    ],
    [
      { text: "📈 Uptrend Pullback", callback_data: `pr:${market}:up:0:00:0` },
      { text: "🚀 Breakout 20h", callback_data: `pr:${market}:bo:0:00:0` },
    ],
    [{ text: "🎯 Template Pak Purbaya (Custom 1–4)", callback_data: `pb:${market}:1110:A:0:00` }],
    [
      { text: "💎 Value Murah", callback_data: `pr:${market}:val:0:00:0` },
      { text: "💰 Dividen ≥ 5%", callback_data: `pr:${market}:div:0:00:0` },
    ],
    [{ text: "⭐ Hybrid: Fundamental Bagus + Diskon", callback_data: `pr:${market}:hyb:0:00:0` }],
  ];
  if (isIdx) {
    keyboard.push([
      { text: "⚡ Live Intraday, BSJP & Watchlist Pagi", callback_data: "live:idx" },
    ]);
  }
  keyboard.push([{ text: "⚙️ Custom Indikator Bebas", callback_data: `m:${market}:1000:A:d1:0:00` }]);
  keyboard.push([{ text: "⬅️ Ganti Pasar", callback_data: "home" }]);

  return {
    text,
    reply_markup: { inline_keyboard: keyboard },
  };
}

function computeSectorStats(snapshot, profiles) {
  const buckets = new Map();
  for (const sec of SECTOR_LIST) {
    buckets.set(sec.code, {
      sec,
      total: 0,
      upCount: 0,
      chSum: 0,
      volSpikeCount: 0,
      movers: [],
    });
  }

  for (const s of snapshot.stocks || []) {
    const sc = resolveStockSectorCode(s, profiles);
    const b = buckets.get(sc);
    if (!b) continue;
    b.total += 1;
    const ch =
      s.ch !== null && s.ch !== undefined
        ? Number(s.ch)
        : Number(s.us || 0) > 0
        ? 1
        : Number(s.ds || 0) > 0
        ? -1
        : 0;
    if (ch > 0) b.upCount += 1;
    b.chSum += ch;
    if (s.vr !== null && s.vr !== undefined && Number(s.vr) > 1.5) b.volSpikeCount += 1;
    b.movers.push({ s: s.s, ch, vr: Number(s.vr || 0) });
  }

  const stats = [];
  for (const b of buckets.values()) {
    const upPct = b.total > 0 ? (b.upCount / b.total) * 100.0 : 0;
    const avgCh = b.total > 0 ? b.chSum / b.total : 0;
    const volRatioShare = b.total > 0 ? b.volSpikeCount / b.total : 0;
    const strengthScore =
      upPct * 0.65 + Math.max(-5, Math.min(5, avgCh)) * 6 + volRatioShare * 25;
    b.movers.sort((a, c) => c.ch - a.ch || c.vr - a.vr);
    const heat = upPct >= 55 ? "🔥" : upPct >= 40 ? "🟢" : "❄️";
    stats.push({
      sec: b.sec,
      total: b.total,
      upCount: b.upCount,
      upPct,
      avgCh,
      volSpikeCount: b.volSpikeCount,
      topMovers: b.movers.slice(0, 3),
      strengthScore,
      heat,
    });
  }

  stats.sort((a, b) => b.strengthScore - a.strengthScore || b.total - a.total);
  return stats;
}

function buildSectorRadarView(snapshot, profiles, market) {
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";
  const stats = computeSectorStats(snapshot, profiles);

  const lines = [
    `🏭 <b>RADAR KEKUATAN 11 SEKTOR — ${flag} ${market.toUpperCase()}</b>`,
    `Data penutupan <b>${escapeHtml(formatDateId(snapshot.as_of_date))}</b>`,
    `<i>Urut dari sektor yang paling banyak sahamnya menguat &amp; ramai:</i>`,
    "",
  ];

  stats.forEach((st, idx) => {
    const avgSign = st.avgCh >= 0 ? "+" : "";
    lines.push(
      `${idx + 1}. ${st.heat} <b>${st.sec.icon} ${escapeHtml(st.sec.name)}</b> (${st.total} shm)\n` +
        `   Naik: <b>${formatNumId(st.upPct, 0)}%</b> (${st.upCount}/${st.total}) • Rata²: <b>${avgSign}${formatNumId(st.avgCh, 1)}%</b> • Vol ramai: ${st.volSpikeCount}`
    );
  });

  lines.push("");
  lines.push(
    "<i>🔥 ≥55% saham naik | 🟢 40–54% naik | ❄️ &lt;40% naik.\nKlik salah satu sektor di bawah untuk memilih indikator analisa pada sektor tersebut. Bukan saran investasi.</i>"
  );

  const kb = [];
  for (let i = 0; i < stats.length; i += 2) {
    kb.push(
      stats.slice(i, i + 2).map((st) => ({
        text: `${st.heat} ${st.sec.icon} ${st.sec.short} (${Math.round(st.upPct)}%↑)`,
        callback_data: `sh:${market}:${st.sec.code}`,
      }))
    );
  }
  kb.push([
    { text: "⬅️ Gaya Trading", callback_data: `hub:${market}` },
    { text: "🏠 Menu Utama", callback_data: "home" },
  ]);

  return { text: lines.join("\n"), reply_markup: { inline_keyboard: kb } };
}

function buildSectorHubView(snapshot, profiles, market, secCode) {
  const sec = SECTOR_BY_CODE[secCode] || SECTOR_LIST[0];
  const code = sec.code;
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";
  const stats = computeSectorStats(snapshot, profiles);
  const st = stats.find((x) => x.sec.code === code) || {
    total: 0,
    upCount: 0,
    upPct: 0,
    avgCh: 0,
    volSpikeCount: 0,
    topMovers: [],
    heat: "🟢",
  };
  const avgSign = st.avgCh >= 0 ? "+" : "";
  const moversTxt =
    st.topMovers.length > 0
      ? st.topMovers
          .map((m) => `${m.s} (${m.ch >= 0 ? "+" : ""}${formatNumId(m.ch, 1)}%)`)
          .join(", ")
      : "-";

  const lbSec = `00${code}`;
  const text =
    `${sec.icon} <b>Sektor ${escapeHtml(sec.name)} — ${flag} ${market.toUpperCase()}</b>\n` +
    `Data penutupan <b>${escapeHtml(formatDateId(snapshot.as_of_date))}</b>\n\n` +
    `📊 <b>Kondisi Sektor Hari Ini:</b>\n` +
    `• Status: ${st.heat} <b>${formatNumId(st.upPct, 0)}% saham naik</b> (${st.upCount}/${st.total} saham)\n` +
    `• Rata-rata perubahan: <b>${avgSign}${formatNumId(st.avgCh, 2)}%</b> | Volume ramai (&gt;1,5x): <b>${st.volSpikeCount} saham</b>\n` +
    `• Penggerak teratas: <b>${escapeHtml(moversTxt)}</b>\n\n` +
    `👇 <b>Pilih indikator / gaya analisa untuk menyaring sektor ${escapeHtml(sec.short)}:</b>`;

  const kb = [
    [{ text: `📋 Semua Saham Terkuat (${st.total} shm)`, callback_data: `pr:${market}:top:0:${lbSec}:0` }],
    [
      { text: "📉 Swing Diskon", callback_data: `pr:${market}:sd:0:${lbSec}:0` },
      { text: "🔄 Swing Rebound", callback_data: `pr:${market}:sr:0:${lbSec}:0` },
    ],
    [
      { text: "📈 Uptrend Pullback", callback_data: `pr:${market}:up:0:${lbSec}:0` },
      { text: "🚀 Breakout 20h", callback_data: `pr:${market}:bo:0:${lbSec}:0` },
    ],
    [{ text: "🎯 Template Pak Purbaya (Custom 1–4)", callback_data: `pb:${market}:1110:A:0:${lbSec}` }],
    [
      { text: "💎 Value Murah", callback_data: `pr:${market}:val:0:${lbSec}:0` },
      { text: "💰 Dividen ≥ 5%", callback_data: `pr:${market}:div:0:${lbSec}:0` },
    ],
    [{ text: "⭐ Hybrid: Bagus + Diskon", callback_data: `pr:${market}:hyb:0:${lbSec}:0` }],
    [{ text: "⚙️ Custom Indikator Bebas", callback_data: `m:${market}:1000:A:d1:0:${lbSec}` }],
    [
      { text: "🏭 Pilih Sektor Lain", callback_data: `sec:${market}` },
      { text: "🎯 Gaya Trading", callback_data: `hub:${market}` },
    ],
  ];

  return { text, reply_markup: { inline_keyboard: kb } };
}

function buildSectorPickerView(parts) {
  // Format sp:<kind>:...
  // - sp:pr:<market>:<presetId>:<priceCode>:<lb>
  // - sp:pb:<market>:<bits>:<modeChar>:<priceCode>:<lb>
  // - sp:pbr:<market>:<bits>:<modeChar>:<priceCode>:<lb>
  // - sp:m:<market>:<bits>:<modeChar>:<streakCode>:<priceCode>:<lb>
  // - sp:p:<market>:<bits>:<modeChar>:<streakCode>:<priceCode>:<lb>
  const kind = parts[1] || "pr";
  const market = parts[2] === "us" ? "us" : "idx";
  let lbRaw = "00";
  let makeTarget = (newLb) => `hub:${market}`;

  if (kind === "pr") {
    const presetId = parts[3] || "sd";
    const priceCode = normalizePriceCode(parts[4]);
    lbRaw = parts[5] || "00";
    makeTarget = (newLb) => `pr:${market}:${presetId}:${priceCode}:${newLb}:0`;
  } else if (kind === "pb" || kind === "pbr") {
    const bits = (parts[3] || "1110").slice(0, 4);
    const modeChar = parts[4] === "O" ? "O" : "A";
    const priceCode = normalizePriceCode(parts[5]);
    lbRaw = parts[6] || "00";
    makeTarget = (newLb) =>
      kind === "pb"
        ? `pb:${market}:${bits}:${modeChar}:${priceCode}:${newLb}`
        : `pbr:${market}:${bits}:${modeChar}:${priceCode}:${newLb}:0`;
  } else if (kind === "m" || kind === "p") {
    const bits = (parts[3] || "1000").padEnd(4, "0").slice(0, 4);
    const modeChar = parts[4] === "O" ? "O" : "A";
    const streakCode = normalizeStreakCode(parts[5]);
    const priceCode = normalizePriceCode(parts[6]);
    lbRaw = parts[7] || "00";
    makeTarget = (newLb) =>
      kind === "m"
        ? `m:${market}:${bits}:${modeChar}:${streakCode}:${priceCode}:${newLb}`
        : `p:${market}:${bits}:${modeChar}:${streakCode}:${priceCode}:${newLb}:0`;
  }

  const flags = decodeFlags(lbRaw);
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";
  const text =
    `🏭 <b>Pilih Filter Sektor — ${flag} ${market.toUpperCase()}</b>\n\n` +
    `Sektor aktif saat ini: <b>${escapeHtml(formatSectorFullName(flags.secCode))}</b>\n` +
    `Pilih bidang usaha di bawah untuk langsung menyaring hasil analisa:`;

  const kb = [
    [
      {
        text: `${flags.secCode === "0" ? "✅ " : ""}🌐 Semua Sektor`,
        callback_data: makeTarget(flags.withSec("0")),
      },
    ],
  ];

  for (let i = 0; i < SECTOR_LIST.length; i += 2) {
    kb.push(
      SECTOR_LIST.slice(i, i + 2).map((sec) => ({
        text: `${flags.secCode === sec.code ? "✅ " : ""}${sec.icon} ${sec.short}`,
        callback_data: makeTarget(flags.withSec(sec.code)),
      }))
    );
  }

  kb.push([{ text: "⬅️ Batal / Kembali", callback_data: makeTarget(flags.lb) }]);
  return { text, reply_markup: { inline_keyboard: kb } };
}

function buildLiveMenuView() {
  const text =
    "⚡ <b>Live Intraday, BSJP &amp; Watchlist Pagi — 🇮🇩 IDX</b>\n\n" +
    "Menu khusus untuk memantau momentum pagi, <b>Open = Low</b>, &amp; kandidat <b>BSJP sore</b> pada semua saham IDX (likuid &amp; non-likuid; non-likuid ditandai 🔸).\n\n" +
    "⏰ <b>Jadwal Alert Otomatis (Senin–Jumat):</b>\n" +
    "• <b>08:15 WIB</b> — 📋 Watchlist Pantau Pagi (instan dr tutup kemarin)\n" +
    "• <b>09:20 WIB</b> — ⚡ Alert Awal Sesi (lonjakan pagi / Open=Low)\n" +
    "• <b>15:20 WIB</b> — 🌅 Alert BSJP Sore (jelang pre-closing 15:50 WIB)\n\n" +
    "<i>Catatan: Data live gratis IDX punya jeda ±10–15 menit &amp; tanpa bid/offer. Gunakan hasil bot sebagai radar, lalu cek bid/offer real-time di Stockbit sebelum eksekusi. Bukan saran investasi.</i>";

  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [{ text: "📋 Watchlist Pantau Pagi (Instan)", callback_data: "wl:idx:0:0:0" }],
        [{ text: "🌅 BSJP Custom (Scan Live)", callback_data: "bsjp:11110:1:0" }],
        [{ text: "⚡ Scan Live Awal Sesi / Momentum", callback_data: "lr:opening" }],
        [{ text: "🟢 Scan Live Open = Low Sekarang", callback_data: "lr:open_low" }],
        [
          { text: "⬅️ Gaya Trading", callback_data: "hub:idx" },
          { text: "🏠 Menu Utama", callback_data: "home" },
        ],
      ],
    },
  };
}

const BSJP_KEYS = ["vol", "fca", "fresh", "high_ma", "ol"];
const BSJP_LABELS = {
  vol: "Vol ≥ 1,3x rata²",
  fca: "Hindari FCA (≥ Rp 51)",
  fresh: "Naik +1–10% & Belum Ketinggian",
  high_ma: "Dekat High (≤1,5%) & > MA5/20",
  ol: "Wajib Open = Low (opsional)",
};
const BSJP_VAL_CODES = ["0", "1", "2", "3"];
const BSJP_VAL_LABELS = {
  "0": "Semua",
  "1": "≥ Rp 500 Jt",
  "2": "≥ Rp 1 M",
  "3": "≥ Rp 10 M",
};

function decodeBsjpOpts(bitsRaw, valRaw, priceRaw) {
  const cleanBits = String(bitsRaw || "11110")
    .replace(/[^01]/g, "")
    .padEnd(5, "0")
    .slice(0, 5);
  const valCode = BSJP_VAL_CODES.includes(String(valRaw)) ? String(valRaw) : "1";
  const priceCode = normalizePriceCode(priceRaw);
  return {
    bits: cleanBits,
    valCode,
    valLabel: BSJP_VAL_LABELS[valCode],
    priceCode,
    priceLabel: formatPriceFilterLabel("idx", priceCode),
    optsStr: `${cleanBits}:${valCode}:${priceCode}`,
  };
}

function nextBsjpValCode(cur) {
  const idx = BSJP_VAL_CODES.indexOf(String(cur));
  return BSJP_VAL_CODES[(idx + 1) % BSJP_VAL_CODES.length];
}

function formatBsjpActiveSummary(state) {
  const parts = [];
  if (state.bits[0] === "1") parts.push("Vol ≥ 1,3x");
  parts.push(`Transaksi ${state.valLabel}`);
  if (state.bits[1] === "1") parts.push("≥ Rp 51");
  if (state.bits[2] === "1") parts.push("+1–10% & Fresh (naik ≤2h, RSI < 75)");
  if (state.bits[3] === "1") parts.push("Dekat High ≤ 1,5% & > MA5/20");
  if (state.bits[4] === "1") parts.push("Wajib Open = Low");
  parts.push(`Harga: ${state.priceLabel}`);
  return parts;
}

function buildBsjpMenuView(state) {
  const summaryLines = formatBsjpActiveSummary(state)
    .map((p) => `• ${escapeHtml(p)}`)
    .join("\n");

  const text =
    "🌅 <b>BSJP Custom (Scan Live) — 🇮🇩 IDX</b>\n\n" +
    "Atur filter BSJP sesuai keinginan lalu tekan <b>Jalankan Scan Live BSJP</b>:\n" +
    `${summaryLines}\n\n` +
    "<i>Bonus urutan teratas otomatis diberikan untuk saham <b>Open = Low</b>, <b>Breakout 20h</b>, &amp; <b>DI+ &gt; DI-</b>.</i>";

  const rows = BSJP_KEYS.map((key, idx) => {
    const checked = state.bits[idx] === "1" ? "✅" : "⬜";
    const toggled = toggleBit(state.bits, idx);
    return [
      {
        text: `${checked} ${BSJP_LABELS[key]}`,
        callback_data: `bsjp:${toggled}:${state.valCode}:${state.priceCode}`,
      },
    ];
  });

  rows.push([
    {
      text: `💧 Transaksi: ${state.valLabel}`,
      callback_data: `bsjp:${state.bits}:${nextBsjpValCode(state.valCode)}:${state.priceCode}`,
    },
    {
      text: `💰 Harga: ${state.priceLabel}`,
      callback_data: `bsjp:${state.bits}:${state.valCode}:${nextPriceCode(state.priceCode)}`,
    },
  ]);

  rows.push([
    {
      text: "🚀 Jalankan Scan Live BSJP",
      callback_data: `bsjpr:${state.bits}:${state.valCode}:${state.priceCode}`,
    },
  ]);

  rows.push([
    { text: "⬅️ Menu Live & BSJP", callback_data: "live:idx" },
    { text: "🏠 Menu Utama", callback_data: "home" },
  ]);

  return { text, reply_markup: { inline_keyboard: rows } };
}

function evaluateWatchlistStock(stock, priceCode, liqOnly = false) {
  if (!stock) return null;
  if (liqOnly && stock.liq !== true) return null;
  const c = Number(stock.c || 0);
  const o = Number(stock.o || 0);
  const h = Number(stock.h || 0);
  const m5 = Number(stock.m5 || 0);
  const m20 = Number(stock.m20 || 0);
  const m200 = Number(stock.m200 || 0);
  const hi20 = Number(stock.hi20 || 0);
  const ch = Number(stock.ch || 0);
  const vr = stock.vr !== null && stock.vr !== undefined ? Number(stock.vr) : 0;

  if (c <= 0 || o <= 0 || h <= 0 || c < o) return null;
  if (!matchesPriceRange(c, priceCode)) return null;
  if (ch < 1.5 || ch > 20.0) return null;

  const fromHighPct = ((h - c) / h) * 100.0;
  if (fromHighPct > 2.5) return null;
  if (!(m5 > 0 && c > m5 && m20 > 0 && c > m20)) return null;

  const isOl = isStockOpenLow(stock);
  const isBo20 = hi20 > 0 && c >= hi20;
  if (!(vr >= 1.3 || isOl || isBo20)) return null;

  const score =
    (isOl ? 30 : 0) +
    (isBo20 ? 20 : 0) +
    Math.min(vr, 4) * 10 +
    Math.max(0, 2.5 - fromHighPct) * 6 +
    (m200 > 0 && c > m200 ? 10 : 0);

  return {
    ...stock,
    ch,
    vrVal: vr,
    isOl,
    isBo20,
    fromHighPct: Math.round(fromHighPct * 100) / 100,
    score: Math.round(score * 100) / 100,
  };
}

function buildWatchlistView(snapshot, priceRaw, page, isAlert = false, liqOnly = false) {
  const priceCode = normalizePriceCode(priceRaw);
  const liqChar = liqOnly ? "1" : "0";
  const toggleLiqChar = liqOnly ? "0" : "1";
  const list = [];
  for (const s of snapshot.stocks || []) {
    try {
      const ev = evaluateWatchlistStock(s, priceCode, liqOnly);
      if (ev) list.push(ev);
    } catch {}
  }
  list.sort((a, b) => b.score - a.score);

  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageItems = list.slice(start, start + PAGE_SIZE);
  const currency = snapshot.currency || "Rp";
  const scopeCount = liqOnly ? snapshot.liquid_count : snapshot.valid_count;
  const scopeDesc = liqOnly
    ? `Saham likuid (${scopeCount})`
    : `Semua saham IDX (${scopeCount} dipindai)`;

  const lines = [
    "📋 <b>WATCHLIST PANTAU PAGI IDX</b>",
    `📅 Basis data penutupan: <b>${escapeHtml(formatDateId(snapshot.as_of_date))}</b>`,
    `<i>${scopeDesc} tutup kuat dekat High + momentum/volume untuk dipantau 09:00–09:25 WIB.</i>`,
  ];
  if (!isAlert) {
    lines.push(
      `Harga: <b>${escapeHtml(formatPriceFilterLabel("idx", priceCode))}</b> | Cakupan: <b>${liqOnly ? "Likuid saja" : "Semua saham"}</b>`
    );
  }
  lines.push("");

  if (total === 0) {
    lines.push(
      `ℹ️ Tidak ada ${liqOnly ? "saham likuid" : "saham IDX"} yang memenuhi kriteria watchlist pantau pagi pada filter ini.`
    );
    lines.push("💡 Gunakan <b>⚡ Scan Live Awal Sesi</b> setelah jam 09:20 WIB untuk pantau lonjakan pagi.");
  } else {
    lines.push(
      isAlert
        ? `🟢 <b>LOLOS: ${total} saham</b> (tampilkan ${pageItems.length} skor tertinggi)`
        : `🟢 <b>LOLOS: ${total} saham</b> (hal ${safePage + 1}/${totalPages}, urut skor tertinggi)`
    );
    pageItems.forEach((it, idx) => {
      const rank = start + idx + 1;
      const link = stockChartUrl(it.s, "idx");
      const priceStr = formatPriceId(it.c, currency);
      const chStr = formatNumId(it.ch, 1);
      const vrStr = it.vrVal > 0 ? `${formatNumId(it.vrVal, 1)}x` : "-";
      const liqTag = it.liq ? "" : " 🔸";
      const badges = [];
      if (it.isOl) badges.push("🟢 Open=Low");
      if (it.isBo20) badges.push("🔥 Breakout 20h");
      badges.push(
        it.fromHighPct <= 0.05 ? "Di High" : `Dekat High (-${formatNumId(it.fromHighPct, 1)}%)`
      );
      lines.push(
        `${rank}. <a href="${link}"><b>${escapeHtml(it.s)}</b></a> | ${priceStr} (+${chStr}%)${liqTag}\n` +
          `   Vol: ${vrStr} • ${badges.join(" | ")}`
      );
    });
    lines.push("");
    if (!liqOnly) {
      lines.push("<i>🔸 = transaksi harian di bawah batas likuiditas tinggi (hati-hati bid/offer tipis).</i>");
    }
    lines.push("<i>Cek bid/offer real-time di Stockbit jam 08:50–09:25 WIB sebelum masuk/jual BSJP.</i>");
  }
  lines.push("<i>Bukan saran investasi.</i>");

  const kb = [];
  for (let i = 0; i < pageItems.length; i += 5) {
    kb.push(
      pageItems.slice(i, i + 5).map((it) => ({
        text: `🔍 ${it.s}`,
        callback_data: isAlert
          ? `d:idx:${it.s}:wl:0:0:0`
          : `d:idx:${it.s}:wl:${priceCode}:${liqChar}:${safePage}`,
      }))
    );
  }

  if (!isAlert && totalPages > 1) {
    const nav = [];
    if (safePage > 0) {
      nav.push({
        text: "⬅️ Sebelumnya",
        callback_data: `wl:idx:${priceCode}:${liqChar}:${safePage - 1}`,
      });
    }
    if (safePage + 1 < totalPages) {
      nav.push({
        text: "Lihat selanjutnya ➡️",
        callback_data: `wl:idx:${priceCode}:${liqChar}:${safePage + 1}`,
      });
    }
    if (nav.length > 0) kb.push(nav);
  }

  if (!isAlert) {
    const nextP = nextPriceCode(priceCode);
    kb.push([
      {
        text: liqOnly ? "💧 Likuid saja (ubah)" : "🌐 Semua saham (ubah)",
        callback_data: `wl:idx:${priceCode}:${toggleLiqChar}:0`,
      },
      {
        text: `💰 Harga: ${formatPriceFilterLabel("idx", priceCode)}`,
        callback_data: `wl:idx:${nextP}:${liqChar}:0`,
      },
    ]);
    kb.push([
      { text: "⚡ Menu Live & BSJP", callback_data: "live:idx" },
      { text: "⬅️ Gaya Trading", callback_data: "hub:idx" },
    ]);
  } else {
    kb.push([
      { text: "⚡ Menu Live & BSJP", callback_data: "live:idx" },
      { text: "🏠 Menu Utama", callback_data: "home" },
    ]);
  }

  return { text: lines.join("\n"), reply_markup: { inline_keyboard: kb } };
}

async function triggerIntradayWorkflow(
  env,
  mode,
  triggerSource = "manual",
  messageId = "",
  bsjpOpts = "11110:1:0"
) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/intraday_idx.yml/dispatches`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "stock-screener-telegram-worker",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: {
        mode,
        trigger_source: triggerSource,
        message_id: messageId ? String(messageId) : "",
        bsjp_opts: bsjpOpts || "11110:1:0",
      },
    }),
  });
  if (!resp.ok) {
    const detail = await resp.text();
    throw new Error(`Gagal memicu scan intraday (HTTP ${resp.status}): ${detail.slice(0, 180)}`);
  }
}

function buildPurbayaMenuView(market, state) {
  const title = market === "us" ? "🇺🇸 Saham AS (US)" : "🇮🇩 Saham Indo (IDX)";
  const activeNames =
    state.selected.length > 0
      ? state.selected.map((k) => PURBAYA_LABELS[k]).join("\n  • ")
      : "(Belum ada yang dipilih)";

  const text =
    `🎯 <b>Template Pak Purbaya — ${title}</b>\n\n` +
    `Pilih bebas 1, 2, 3, atau semua 4 indikator:\n` +
    `• <b>Indikator aktif:</b>\n  • ${escapeHtml(activeNames)}\n` +
    `• <b>Sektor:</b> ${escapeHtml(formatSectorFullName(state.secCode))}\n` +
    `• <b>Mode:</b> ${state.mode} | <b>Cakupan:</b> ${state.liqOnly ? "Likuid saja" : "Semua saham"} | <b>Harga:</b> ${escapeHtml(formatPriceFilterLabel(market, state.priceCode))}\n` +
    `• <b>Peluang Naik/Rebound saja:</b> ${state.biasOnly ? "ON (Skor ≥ 56)" : "OFF"}\n\n` +
    `<i>Catatan Pak Purbaya: RSI &amp; StochRSI lebih efektif dipakai saat pasar datar / tren lemah (ADX &lt; 25).</i>`;

  const modeLabel = state.mode === "OR" ? "OR" : "AND";
  const nextMode = state.mode === "OR" ? "A" : "O";
  const toggleLiqLb = state.toggleLiqLb;
  const toggleBiasLb = state.toggleBiasLb;

  const rows = PURBAYA_KEYS.map((key, idx) => {
    const checked = state.bits[idx] === "1" ? "✅" : "⬜";
    const toggled = toggleBit(state.bits, idx);
    return [
      {
        text: `${checked} ${PURBAYA_LABELS[key]}`,
        callback_data: `pb:${market}:${toggled}:${state.modeChar}:${state.priceCode}:${state.lb}`,
      },
    ];
  });

  rows.push([
    {
      text: `🔀 Mode: ${modeLabel}`,
      callback_data: `pb:${market}:${state.bits}:${nextMode}:${state.priceCode}:${state.lb}`,
    },
    {
      text: state.liqOnly ? "✅ Likuid saja" : "🌐 Semua saham",
      callback_data: `pb:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${toggleLiqLb}`,
    },
  ]);

  rows.push([
    {
      text: state.biasOnly ? "✅ 🧭 Peluang Naik/Rebound: ON" : "⬜ 🧭 Peluang Naik/Rebound: OFF",
      callback_data: `pb:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${toggleBiasLb}`,
    },
  ]);

  rows.push([
    {
      text: `🏭 Sektor: ${formatSectorFilterLabel(state.secCode)}`,
      callback_data: `sp:pb:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${state.lb}`,
    },
  ]);

  const priceBtn = (val) => ({
    text: `${state.priceCode === val ? "✅ " : ""}${formatPriceFilterLabel(market, val)}`,
    callback_data: `pb:${market}:${state.bits}:${state.modeChar}:${val}:${state.lb}`,
  });
  rows.push([priceBtn("0"), priceBtn("1")]);
  rows.push([priceBtn("2"), priceBtn("3")]);

  rows.push([
    {
      text: "🚀 Jalankan Scan Pak Purbaya",
      callback_data: `pbr:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${state.lb}:0`,
    },
  ]);
  rows.push([
    state.secCode !== "0"
      ? { text: "🏭 Menu Sektor", callback_data: `sh:${market}:${state.secCode}` }
      : { text: "⬅️ Gaya Trading", callback_data: `hub:${market}` },
    { text: "🏠 Menu Utama", callback_data: "home" },
  ]);

  return { text, reply_markup: { inline_keyboard: rows } };
}

function formatPresetLine(it, rank, market, currency, presetDef) {
  const link = stockChartUrl(it.s, market);
  const closeStr = formatPriceId(it.c, currency);
  const gapTag = it.gap ? " ⚠️bolong" : "";
  const liqTag = it.liq ? "" : " 🔸";

  if (presetDef.cat === "top") {
    const chVal = it.ch !== null && it.ch !== undefined ? Number(it.ch) : 0;
    const chStr = `${chVal >= 0 ? "+" : ""}${formatNumId(chVal, 1)}%`;
    const vrStr = it.vr !== null && it.vr !== undefined ? `${formatNumId(it.vr, 1)}x` : "-";
    return (
      `${rank}. <a href="${link}"><b>${escapeHtml(it.s)}</b></a> | ${closeStr} (${chStr}) | ` +
      `Skor <b>${it.biasScore}</b> (${escapeHtml(it.biasLabel)}) | Vol ${vrStr}${liqTag}${gapTag}`
    );
  }

  if (presetDef.cat === "fund") {
    const peStr = it.pe !== null && it.pe !== undefined ? formatNumId(it.pe, 1) : "-";
    const pbvStr = it.pbv !== null && it.pbv !== undefined ? formatNumId(it.pbv, 1) : "-";
    const roeStr = it.roe !== null && it.roe !== undefined ? `${formatNumId(it.roe, 0)}%` : "-";
    const dyStr = it.dy !== null && it.dy !== undefined ? `${formatNumId(it.dy, 1)}%` : "-";
    return (
      `${rank}. <a href="${link}"><b>${escapeHtml(it.s)}</b></a> | ${closeStr} | ` +
      `PER ${peStr} | PBV ${pbvStr} | ROE ${roeStr} | Div ${dyStr}${liqTag}${gapTag}`
    );
  }

  const tpStr = formatShortPrice(it.tp, currency);
  const slStr = formatShortPrice(it.sl, currency);
  const tpSign = it.tpPct >= 0 ? "+" : "";
  const tpPctStr = formatNumId(it.tpPct, 1);
  return (
    `${rank}. <a href="${link}"><b>${escapeHtml(it.s)}</b></a> | ${closeStr} | ` +
    `${formatStreakText(it.ds, it.us)} | SMA21 ${tpStr} (${tpSign}${tpPctStr}%) | SL -7% ${slStr}${liqTag}${gapTag}`
  );
}

function buildPresetResultView(snapshot, market, presetId, priceRaw, lbRaw, page, profiles = null) {
  const presetDef = PRESET_DEFS[presetId] || PRESET_DEFS.sd;
  const priceCode = normalizePriceCode(priceRaw);
  const flags = decodeFlags(lbRaw);
  const settings = snapshot.settings || {};
  const currency = snapshot.currency || (market === "us" ? "$" : "Rp");

  const list = [];
  for (const s of snapshot.stocks || []) {
    try {
      const ev = evaluatePresetStock(s, presetId, priceCode, flags, settings, profiles);
      if (ev) list.push(ev);
    } catch {}
  }
  list.sort((a, b) => b.score - a.score);

  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageItems = list.slice(start, start + PAGE_SIZE);
  const warnLimit = Number(settings.many_signals_warning_threshold ?? 15);
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";
  const linkSource = market === "idx" ? "Stockbit" : "TradingView";

  const lines = [
    `📊 <b>${escapeHtml(presetDef.name)} — ${flag} ${market.toUpperCase()}</b>`,
    `Data penutupan <b>${escapeHtml(formatDateId(snapshot.as_of_date))}</b>`,
    `<i>${escapeHtml(presetDef.desc)}</i>`,
    `Sektor: <b>${escapeHtml(formatSectorFullName(flags.secCode))}</b>`,
    `Harga: <b>${escapeHtml(formatPriceFilterLabel(market, priceCode))}</b> | Cakupan: <b>${flags.liqOnly ? "Likuid saja" : "Semua saham"}</b> | Peluang Naik/Rebound: <b>${flags.biasOnly ? "ON" : "OFF"}</b>`,
    `Dipindai: ${snapshot.valid_count}/${snapshot.total_universe} | Likuid: ${snapshot.liquid_count}`,
    "",
  ];

  if (total > warnLimit) {
    lines.push(`⚠️ <b>Peringatan:</b> banyak sinyal serentak (${total} saham).`);
    lines.push("");
  }

  if (total === 0) {
    lines.push("ℹ️ Tidak ada saham yang lolos kriteria preset ini.");
    if (flags.biasOnly) {
      lines.push("💡 Coba matikan filter <b>Peluang Naik/Rebound</b> di bawah jika hasil kosong.");
    } else if (flags.liqOnly) {
      lines.push("💡 Coba ubah cakupan ke <b>Semua saham</b> di tombol bawah.");
    }
  } else {
    lines.push(`🟢 <b>LOLOS: ${total} saham</b> (hal ${safePage + 1}/${totalPages}, urut skor tertinggi)`);
    pageItems.forEach((it, idx) => {
      lines.push(formatPresetLine(it, start + idx + 1, market, currency, presetDef));
    });
  }

  if (!flags.liqOnly) {
    lines.push("");
    lines.push("<i>🔸 = transaksi harian di bawah batas likuiditas tinggi.</i>");
  }
  lines.push(`<i>Klik nama saham untuk buka di ${linkSource}, atau tekan Detail. Bukan saran investasi.</i>`);

  const kb = [];
  for (let i = 0; i < pageItems.length; i += 5) {
    kb.push(
      pageItems.slice(i, i + 5).map((it) => ({
        text: `🔍 ${it.s}`,
        callback_data: `d:${market}:${it.s}:pr:${presetId}:${priceCode}:${flags.lb}:${safePage}`,
      }))
    );
  }

  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) {
      nav.push({
        text: "⬅️ Sebelumnya",
        callback_data: `pr:${market}:${presetId}:${priceCode}:${flags.lb}:${safePage - 1}`,
      });
    }
    if (safePage + 1 < totalPages) {
      nav.push({
        text: "Lihat selanjutnya ➡️",
        callback_data: `pr:${market}:${presetId}:${priceCode}:${flags.lb}:${safePage + 1}`,
      });
    }
    if (nav.length > 0) kb.push(nav);
  }

  const toggleLiqLb = flags.toggleLiqLb;
  const toggleBiasLb = flags.toggleBiasLb;
  const nextP = nextPriceCode(priceCode);

  kb.push([
    {
      text: flags.biasOnly ? "✅ 🧭 Peluang Naik/Rebound: ON" : "⬜ 🧭 Peluang Naik/Rebound: OFF",
      callback_data: `pr:${market}:${presetId}:${priceCode}:${toggleBiasLb}:0`,
    },
    {
      text: `🏭 Sektor: ${formatSectorFilterLabel(flags.secCode)}`,
      callback_data: `sp:pr:${market}:${presetId}:${priceCode}:${flags.lb}`,
    },
  ]);

  kb.push([
    {
      text: flags.liqOnly ? "💧 Likuid saja (ubah)" : "🌐 Semua saham (ubah)",
      callback_data: `pr:${market}:${presetId}:${priceCode}:${toggleLiqLb}:0`,
    },
    {
      text: `💰 Harga: ${formatPriceFilterLabel(market, priceCode)}`,
      callback_data: `pr:${market}:${presetId}:${nextP}:${flags.lb}:0`,
    },
  ]);

  kb.push([
    flags.secCode !== "0"
      ? { text: "🏭 Menu Sektor", callback_data: `sh:${market}:${flags.secCode}` }
      : { text: "⬅️ Gaya Trading", callback_data: `hub:${market}` },
    { text: "🏠 Menu Utama", callback_data: "home" },
  ]);

  return { text: lines.join("\n"), reply_markup: { inline_keyboard: kb } };
}

function buildPurbayaResultView(snapshot, market, state, page, profiles = null) {
  const andList = [];
  const orList = [];
  for (const s of snapshot.stocks || []) {
    try {
      const ev = evaluatePurbayaStock(s, state, profiles);
      if (!ev) continue;
      if (ev.passesAnd) andList.push(ev);
      if (ev.passesOr) orList.push(ev);
    } catch {}
  }
  andList.sort((a, b) => b.score - a.score);
  orList.sort((a, b) => b.score - a.score);

  const activeList = state.mode === "OR" ? orList : andList;
  const currency = snapshot.currency || (market === "us" ? "$" : "Rp");
  const total = activeList.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageItems = activeList.slice(start, start + PAGE_SIZE);
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";
  const linkSource = market === "idx" ? "Stockbit" : "TradingView";

  const shortNames = {
    ma5_20: "MA5&20",
    bb_safe: "BB20",
    dmi_adx: "DMI/ADX",
    rsi_stoch: "RSI/StochRSI",
  };
  const activeLabels = state.selected.map((k) => shortNames[k] || k).join(", ");

  const lines = [
    `🎯 <b>PAK PURBAYA — ${flag} ${market.toUpperCase()}</b>`,
    `Data penutupan <b>${escapeHtml(formatDateId(snapshot.as_of_date))}</b>`,
    `Aktif (<b>${state.mode}</b>): ${escapeHtml(activeLabels)}`,
    `Sektor: <b>${escapeHtml(formatSectorFullName(state.secCode))}</b>`,
    `Harga: <b>${escapeHtml(formatPriceFilterLabel(market, state.priceCode))}</b> | Cakupan: <b>${state.liqOnly ? "Likuid saja" : "Semua saham"}</b> | Peluang Naik/Rebound: <b>${state.biasOnly ? "ON" : "OFF"}</b>`,
    "",
  ];

  if (total === 0) {
    lines.push("ℹ️ Tidak ada saham yang lolos kombinasi indikator Pak Purbaya saat ini.");
    if (state.mode === "AND" && orList.length > 0) {
      lines.push(`💡 Coba tekan tombol pindah ke mode <b>OR (${orList.length} saham)</b> di bawah.`);
    }
  } else {
    lines.push(`🟢 <b>LOLOS: ${total} saham</b> (hal ${safePage + 1}/${totalPages}, urut skor tertinggi)`);
    pageItems.forEach((it, idx) => {
      const rank = start + idx + 1;
      const link = stockChartUrl(it.s, market);
      const closeStr = formatPriceId(it.c, currency);
      const adxStr = it.adx !== null && it.adx !== undefined ? `${formatNumId(it.adx, 0)}${it.adx_u ? "↑" : "↓"}` : "-";
      const dmiDir = it.dip !== null && it.dim !== null ? (it.dip > it.dim ? "DI+&gt;DI-" : "DI-&gt;DI+") : "-";
      const bbStatus = it.bbu && it.c >= it.bbu ? "⚠️BB Atas" : "BB Aman";
      const rsiStr = it.rsi !== null && it.rsi !== undefined ? formatNumId(it.rsi, 0) : "-";
      const srsiStr = it.srsi !== null && it.srsi !== undefined ? formatNumId(it.srsi, 0) : "-";
      const liqTag = it.liq ? "" : " 🔸";
      const gapTag = it.gap ? " ⚠️bolong" : "";

      lines.push(
        `${rank}. <a href="${link}"><b>${escapeHtml(it.s)}</b></a> | ${closeStr} | ` +
          `ADX ${adxStr} (${dmiDir}) | ${bbStatus} | RSI ${rsiStr}/SRSI ${srsiStr}${liqTag}${gapTag}`
      );
    });
  }

  if (!state.liqOnly) {
    lines.push("");
    lines.push("<i>🔸 = transaksi harian di bawah batas likuiditas tinggi.</i>");
  }
  lines.push(`<i>Klik nama saham untuk buka di ${linkSource}, atau tekan Detail. Bukan saran investasi.</i>`);

  const kb = [];
  for (let i = 0; i < pageItems.length; i += 5) {
    kb.push(
      pageItems.slice(i, i + 5).map((it) => ({
        text: `🔍 ${it.s}`,
        callback_data: `d:${market}:${it.s}:pb:${state.bits}${state.modeChar}:${state.priceCode}:${state.lb}:${safePage}`,
      }))
    );
  }

  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) {
      nav.push({
        text: "⬅️ Sebelumnya",
        callback_data: `pbr:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${state.lb}:${safePage - 1}`,
      });
    }
    if (safePage + 1 < totalPages) {
      nav.push({
        text: "Lihat selanjutnya ➡️",
        callback_data: `pbr:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${state.lb}:${safePage + 1}`,
      });
    }
    if (nav.length > 0) kb.push(nav);
  }

  const otherMode = state.mode === "OR" ? "A" : "O";
  const andTag = state.mode === "AND" ? "✅ AND" : "AND";
  const orTag = state.mode === "OR" ? "✅ OR" : "OR";
  const toggleBiasLb = state.toggleBiasLb;

  kb.push([
    {
      text: `🔀 ${andTag}: ${andList.length} saham | ${orTag}: ${orList.length} saham`,
      callback_data: `pbr:${market}:${state.bits}:${otherMode}:${state.priceCode}:${state.lb}:0`,
    },
  ]);

  kb.push([
    {
      text: state.biasOnly ? "✅ 🧭 Peluang Naik/Rebound: ON" : "⬜ 🧭 Peluang Naik/Rebound: OFF",
      callback_data: `pbr:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${toggleBiasLb}:0`,
    },
    {
      text: `🏭 Sektor: ${formatSectorFilterLabel(state.secCode)}`,
      callback_data: `sp:pbr:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${state.lb}`,
    },
  ]);

  kb.push([
    {
      text: "⚙️ Ubah Template Pak Purbaya",
      callback_data: `pb:${market}:${state.bits}:${state.modeChar}:${state.priceCode}:${state.lb}`,
    },
    state.secCode !== "0"
      ? { text: "🏭 Menu Sektor", callback_data: `sh:${market}:${state.secCode}` }
      : { text: "🎯 Gaya Trading", callback_data: `hub:${market}` },
  ]);

  return { text: lines.join("\n"), reply_markup: { inline_keyboard: kb } };
}

function buildScanResultView(snapshot, market, state, page, profiles = null) {
  const settings = snapshot.settings || {};
  const andList = [];
  const orList = [];

  for (const stock of snapshot.stocks || []) {
    try {
      const ev = evaluateCustomStock(stock, state, settings, profiles);
      if (!ev) continue;
      if (ev.passesAnd) andList.push(ev);
      if (ev.passesOr) orList.push(ev);
    } catch {}
  }
  andList.sort((a, b) => b.score - a.score);
  orList.sort((a, b) => b.score - a.score);

  const activeList = state.mode === "OR" ? orList : andList;
  const currency = snapshot.currency || (market === "us" ? "$" : "Rp");
  const total = activeList.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageItems = activeList.slice(start, start + PAGE_SIZE);
  const warnLimit = Number(settings.many_signals_warning_threshold ?? 15);

  const indLabels = state.selected.map((k) => INDICATOR_LABELS[k] || k).join(", ");
  const dateHeader = formatDateId(snapshot.as_of_date);
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";
  const liqLabel = state.liqOnly ? "Likuid saja" : "Semua saham";
  const linkSource = market === "idx" ? "Stockbit" : "TradingView";

  const lines = [
    `📊 <b>CUSTOM SCREENER ${flag} ${market.toUpperCase()}</b>`,
    `Data penutupan <b>${escapeHtml(dateHeader)}</b>`,
    `Indikator (<b>${state.mode}</b>): ${escapeHtml(indLabels)}`,
    `Sektor: <b>${escapeHtml(formatSectorFullName(state.secCode))}</b>`,
    `Arah H-n: <b>${escapeHtml(formatStreakLabel(state.streakCode))}</b> | Harga: <b>${escapeHtml(formatPriceFilterLabel(market, state.priceCode))}</b> | Cakupan: <b>${liqLabel}</b> | Peluang Naik/Rebound: <b>${state.biasOnly ? "ON" : "OFF"}</b>`,
    `Dipindai: ${snapshot.valid_count}/${snapshot.total_universe} (&gt;=252 hari) | Likuid: ${snapshot.liquid_count}`,
    "",
  ];

  if (total > warnLimit) {
    lines.push(
      `⚠️ <b>Peringatan:</b> banyak sinyal serentak (${total} saham), pasar mungkin sedang bergerak serempak.`
    );
    lines.push("");
  }

  if (total === 0) {
    lines.push("ℹ️ Tidak ada saham yang lolos kriteria saat ini.");
    if (state.mode === "AND" && orList.length > 0) {
      lines.push(`💡 Coba tekan tombol pindah ke mode <b>OR (${orList.length} saham)</b> di bawah.`);
    }
    if (state.selected.includes("open_low") && state.streakDir === "down") {
      lines.push(
        "💡 <i>Tips: Saham Open = Low umumnya hijau/naik — coba ubah Arah H-n ke <b>Naik H-1</b> atau <b>Nonaktif</b> di menu filter.</i>"
      );
    }
  } else {
    lines.push(
      `🟢 <b>LOLOS: ${total} saham</b> (hal ${safePage + 1}/${totalPages}, urut skor tertinggi)`
    );
    pageItems.forEach((it, idx) => {
      const rank = start + idx + 1;
      const tv = stockChartUrl(it.s, market);
      const closeStr = formatPriceId(it.c, currency);
      const tpStr = formatShortPrice(it.tp, currency);
      const slStr = formatShortPrice(it.sl, currency);
      const tpSign = it.tpPct >= 0 ? "+" : "";
      const tpPctStr = formatNumId(it.tpPct, 1);
      const olTag = isStockOpenLow(it) ? " 🟢OL" : "";
      const gapTag = it.gap ? " ⚠️bolong" : "";
      const liqTag = it.liq ? "" : " 🔸";
      lines.push(
        `${rank}. <a href="${tv}"><b>${escapeHtml(it.s)}</b></a> | ${closeStr} | ` +
          `${formatStreakText(it.ds, it.us)} | SMA21 ${tpStr} (${tpSign}${tpPctStr}%) | SL -7% ${slStr}${olTag}${liqTag}${gapTag}`
      );
    });
  }

  if (!state.liqOnly) {
    lines.push("");
    lines.push("<i>🔸 = transaksi harian di bawah batas likuiditas tinggi.</i>");
  }
  if (snapshot.gap_count > 0) {
    lines.push(`<i>Catatan: ${snapshot.gap_count} saham di cache punya data bolong (ditandai ⚠️bolong jika lolos).</i>`);
  }
  lines.push(
    `<i>Aturan jual: kembali ke SMA21, maks 10 hari, atau SL -7%. Klik kode saham untuk buka di ${linkSource}. Bukan saran investasi.</i>`
  );

  const kb = [];
  for (let i = 0; i < pageItems.length; i += 5) {
    kb.push(
      pageItems.slice(i, i + 5).map((it) => ({
        text: `🔍 ${it.s}`,
        callback_data: `d:${market}:${it.s}:c:${state.bits}${state.modeChar}${state.streakCode}:${state.priceCode}:${state.lb}:${safePage}`,
      }))
    );
  }

  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) {
      nav.push({
        text: "⬅️ Sebelumnya",
        callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streakCode}:${state.priceCode}:${state.lb}:${safePage - 1}`,
      });
    }
    if (safePage + 1 < totalPages) {
      nav.push({
        text: "Lihat selanjutnya ➡️",
        callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streakCode}:${state.priceCode}:${state.lb}:${safePage + 1}`,
      });
    }
    if (nav.length > 0) kb.push(nav);
  }

  const otherModeChar = state.mode === "OR" ? "A" : "O";
  const andTag = state.mode === "AND" ? "✅ AND" : "AND";
  const orTag = state.mode === "OR" ? "✅ OR" : "OR";
  const toggleLiqLb = state.toggleLiqLb;
  const toggleBiasLb = state.toggleBiasLb;

  kb.push([
    {
      text: `🔀 ${andTag}: ${andList.length} saham | ${orTag}: ${orList.length} saham`,
      callback_data: `p:${market}:${state.bits}:${otherModeChar}:${state.streakCode}:${state.priceCode}:${state.lb}:0`,
    },
  ]);

  kb.push([
    {
      text: state.biasOnly ? "✅ 🧭 Peluang Naik/Rebound: ON" : "⬜ 🧭 Peluang Naik/Rebound: OFF",
      callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streakCode}:${state.priceCode}:${toggleBiasLb}:0`,
    },
    {
      text: `🏭 Sektor: ${formatSectorFilterLabel(state.secCode)}`,
      callback_data: `sp:p:${market}:${state.bits}:${state.modeChar}:${state.streakCode}:${state.priceCode}:${state.lb}`,
    },
  ]);

  kb.push([
    {
      text: state.liqOnly
        ? "💧 Cakupan: Likuid saja (ubah ke Semua)"
        : "🌐 Cakupan: Semua saham (ubah ke Likuid)",
      callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streakCode}:${state.priceCode}:${toggleLiqLb}:0`,
    },
  ]);

  kb.push([
    {
      text: "⚙️ Ubah Filter",
      callback_data: `m:${market}:${state.bits}:${state.modeChar}:${state.streakCode}:${state.priceCode}:${state.lb}`,
    },
    state.secCode !== "0"
      ? { text: "🏭 Menu Sektor", callback_data: `sh:${market}:${state.secCode}` }
      : { text: "🎯 Gaya Trading", callback_data: `hub:${market}` },
  ]);

  return { text: lines.join("\n"), reply_markup: { inline_keyboard: kb } };
}

function buildTradingPlanAnalysis(stock, currency, slPct) {
  const close = Number(stock.c);
  const m5 = Number(stock.m5 || 0);
  const m20 = Number(stock.m20 || 0);
  const m21 = Number(stock.m21 || 0);
  const m63 = Number(stock.m63 || 0);
  const m200 = Number(stock.m200 || 0);
  const bbu = Number(stock.bbu || 0);
  const hi20 = Number(stock.hi20 || 0);
  const hi60 = Number(stock.hi60 || 0);
  const sup10 = Number(stock.sup10 || 0);

  // 1. Hitung Skor Kecenderungan Arah via helper bersama agar 100% konsisten dengan filter list
  const { biasScore, biasLabel, reasons } = computeBiasAnalysis(stock);

  // 2. Hitung Target TP1, TP2, Stop Loss & R:R adaptif
  const isPullback = m21 > 0 && close < m21;
  let tp1 = 0;
  let tp1Name = "";
  let tp2 = 0;
  let tp2Name = "";
  let sl = Math.max(0.01, close * (1.0 - slPct));
  let slName = "-7%";

  if (isPullback) {
    tp1 = m21;
    tp1Name = "SMA 21";
    const candidates2 = [
      { v: m63, name: "MA 63" },
      { v: bbu, name: "BB Atas" },
      { v: hi20, name: "Res 20h" },
      { v: hi60, name: "Res 60h" },
    ]
      .filter((x) => x.v > tp1 * 1.015)
      .sort((a, b) => a.v - b.v);
    if (candidates2.length > 0) {
      tp2 = candidates2[0].v;
      tp2Name = candidates2[0].name;
    } else {
      tp2 = tp1 * 1.06;
      tp2Name = "+6% di atas SMA 21";
    }
  } else {
    const candidates1 = [
      { v: bbu, name: "BB Atas" },
      { v: hi20, name: "Res 20h" },
      { v: hi60, name: "Res 60h" },
    ]
      .filter((x) => x.v > close * 1.03)
      .sort((a, b) => a.v - b.v);
    if (candidates1.length > 0) {
      tp1 = candidates1[0].v;
      tp1Name = candidates1[0].name;
    } else {
      tp1 = close * 1.05;
      tp1Name = "Target +5%";
    }

    const candidates2 = [
      { v: hi60, name: "Res 60h" },
      { v: bbu * 1.04, name: "Ekstensi +4%" },
    ]
      .filter((x) => x.v > tp1 * 1.03)
      .sort((a, b) => a.v - b.v);
    if (candidates2.length > 0) {
      tp2 = candidates2[0].v;
      tp2Name = candidates2[0].name;
    } else {
      tp2 = tp1 * 1.05;
      tp2Name = "Target lanjut";
    }

    // Trailing SL di MA20 jika berada di zona aman (-1,5% s/d -7%)
    if (m20 > close * (1.0 - slPct) && m20 < close * 0.985) {
      sl = m20;
      slName = "MA 20";
    }
  }

  const tp1Pct = ((tp1 - close) / close) * 100.0;
  const tp2Pct = ((tp2 - close) / close) * 100.0;
  const slDistPct = ((sl - close) / close) * 100.0;
  const risk = Math.max(0.0001, close - sl);
  const rr1 = Math.max(0, (tp1 - close) / risk);
  const rr2 = Math.max(0, (tp2 - close) / risk);

  const planLines = [
    "",
    `🧭 <b>ANALISIS PELUANG &amp; RENCANA TRADING</b>`,
    `• Kecenderungan: <b>${biasLabel}</b> (Skor <b>${biasScore}/100</b>)`,
  ];
  if (reasons.length > 0) {
    planLines.push(`  <i>(${escapeHtml(reasons.slice(0, 3).join(", "))})</i>`);
  }

  if (Number(stock.hn || 0) > 0 && stock.hwr !== null && stock.hwr !== undefined) {
    const upCnt = Math.round((Number(stock.hwr) / 100.0) * Number(stock.hn));
    const upTxt = stock.hup !== null && stock.hup !== undefined ? `+${formatNumId(stock.hup, 1)}%` : "-";
    const dnTxt = stock.hdn !== null && stock.hdn !== undefined ? `${formatNumId(stock.hdn, 1)}%` : "-";
    planLines.push(
      `• Riwayat 2 thn (${stock.hn} kejadian mirip): <b>${formatNumId(stock.hwr, 0)}% naik</b> dalam 10 hari (${upCnt}/${stock.hn})`
    );
    planLines.push(`  Rata-rata naik: <b>${upTxt}</b> | Rata-rata turun: <b>${dnTxt}</b>`);
  } else {
    planLines.push(`• Riwayat 2 thn: <i>belum ada cukup kejadian pembanding</i>`);
  }

  planLines.push("");
  planLines.push(`🎯 <b>RENCANA AMBIL PROFIT &amp; BATAS RUGI (Close ${formatPriceId(close, currency)})</b>`);
  planLines.push(
    `• TP 1 (${escapeHtml(tp1Name)}): <b>${formatPriceId(tp1, currency)}</b> (+${formatNumId(tp1Pct, 1)}%) | R:R <b>1 : ${formatNumId(rr1, 1)}</b>`
  );
  planLines.push(
    `• TP 2 (${escapeHtml(tp2Name)}): <b>${formatPriceId(tp2, currency)}</b> (+${formatNumId(tp2Pct, 1)}%) | R:R <b>1 : ${formatNumId(rr2, 1)}</b>`
  );
  planLines.push(
    `• Stop Loss (${escapeHtml(slName)}): <b>${formatPriceId(sl, currency)}</b> (${formatNumId(slDistPct, 1)}%)${sup10 > 0 ? ` | Sup 10h: ${formatShortPrice(sup10, currency)}` : ""}`
  );

  return planLines;
}

function buildStockDetailView(snapshot, profiles, market, shortCode, backCallback) {
  const stock = (snapshot.stocks || []).find((s) => s.s === shortCode);
  const prof = profiles ? profiles[shortCode] : null;
  const currency = snapshot.currency || (market === "us" ? "$" : "Rp");
  const settings = snapshot.settings || {};

  if (!stock) {
    return {
      text: `❌ Data detail untuk <b>${escapeHtml(shortCode)}</b> tidak ditemukan di cache.`,
      reply_markup: {
        inline_keyboard: [[{ text: "⬅️ Kembali ke daftar", callback_data: backCallback }]],
      },
    };
  }

  const close = Number(stock.c);
  const slPct = Number(settings.stop_loss_pct ?? 0.07);
  const chartUrl = stockChartUrl(stock.s, market);
  const ds = Number(stock.ds || 0);
  const us = Number(stock.us || 0);

  // Profil perusahaan
  const companyName = prof?.n || stock.s;
  const secLine = prof ? `${prof.sec || "-"} • ${prof.ind || "-"}` : "-";
  const metaParts = [];
  if (prof?.f) metaParts.push(`Berdiri: ${prof.f}`);
  if (prof?.city) metaParts.push(`Pusat: ${prof.city}`);

  const lines = [
    `🔍 <b>DETAIL ${escapeHtml(stock.s)}</b> (${market.toUpperCase()})`,
    `🏢 <b>${escapeHtml(companyName)}</b>`,
    `<i>${escapeHtml(secLine)}${metaParts.length ? ` | ${escapeHtml(metaParts.join(" | "))}` : ""}</i>`,
  ];

  if (prof?.sum) {
    lines.push(`📝 ${escapeHtml(prof.sum)}`);
  }

  lines.push("");
  lines.push(
    `📅 Data: <b>${escapeHtml(formatDateId(stock.d))}</b> (${formatStreakText(ds, us)}) | Likuiditas: <b>${stock.liq ? "Tinggi" : "Menengah/Sepi"}</b>${stock.gap ? " ⚠️<i>bolong</i>" : ""}`
  );
  if (stock.o && stock.h && stock.l) {
    const chVal = stock.ch !== null && stock.ch !== undefined ? Number(stock.ch) : null;
    const chTxt =
      chVal !== null ? ` (${chVal >= 0 ? "+" : ""}${formatNumId(chVal, 1)}%)` : "";
    const olBadge = isStockOpenLow(stock) ? " • 🟢 <b>Open = Low</b>" : "";
    lines.push(
      `📊 O: ${formatShortPrice(stock.o, currency)} | H: ${formatShortPrice(stock.h, currency)} | L: ${formatShortPrice(stock.l, currency)} | C: ${formatShortPrice(close, currency)}${chTxt}${olBadge}`
    );
  }

  // Blok Peluang Historis, Kecenderungan, & Rencana TP1/TP2/SL
  lines.push(...buildTradingPlanAnalysis(stock, currency, slPct));

  // Fundamental
  const peStr = stock.pe !== null && stock.pe !== undefined ? `${formatNumId(stock.pe, 1)}x` : "-";
  const pbvStr = stock.pbv !== null && stock.pbv !== undefined ? `${formatNumId(stock.pbv, 2)}x` : "-";
  const roeStr = stock.roe !== null && stock.roe !== undefined ? `${formatNumId(stock.roe, 1)}%` : "-";
  const dyStr = stock.dy !== null && stock.dy !== undefined ? `${formatNumId(stock.dy, 2)}%` : "-";
  const mcStr = formatMarketCap(stock.mc, currency);

  lines.push("");
  lines.push(`💼 <b>Fundamental:</b> Kap. ${mcStr} | PER <b>${peStr}</b> | PBV <b>${pbvStr}</b> | ROE <b>${roeStr}</b> | Div <b>${dyStr}</b>`);

  // Rata-rata MA
  lines.push("");
  lines.push(`📈 <b>Rata-rata Harga (MA):</b>`);
  lines.push(`• MA5: ${formatPriceId(stock.m5, currency)} | MA20: ${formatPriceId(stock.m20, currency)} | MA21: ${formatPriceId(stock.m21, currency)}`);
  lines.push(`• MA63: ${formatPriceId(stock.m63, currency)} | MA200: ${formatPriceId(stock.m200, currency)} | MA252: ${formatPriceId(stock.m252, currency)}`);

  // Pak Purbaya indicators
  const bbStatus =
    stock.bbu && close >= Number(stock.bbu)
      ? "⚠️ Kemahalan (≥ Pita Atas)"
      : stock.bbl && close <= Number(stock.bbl)
      ? "Di Pita Bawah (murah)"
      : "Normal";
  const adxVal = stock.adx !== null && stock.adx !== undefined ? Number(stock.adx) : null;
  const adxAdvice =
    adxVal === null
      ? "-"
      : adxVal >= 25
      ? "Tren Kuat (ADX ≥ 25)"
      : "Sideways (ADX &lt; 25 → RSI/StochRSI efektif)";

  lines.push("");
  lines.push(`🎯 <b>Indikator Pak Purbaya &amp; Momentum:</b>`);
  lines.push(
    `• BB(20,2): Atas ${formatShortPrice(stock.bbu, currency)} | Bawah ${formatShortPrice(stock.bbl, currency)} (${bbStatus})`
  );
  lines.push(
    `• DMI/ADX: ADX <b>${adxVal !== null ? formatNumId(adxVal, 1) + (stock.adx_u ? "↑" : "↓") : "-"}</b> | DI+ ${stock.dip !== null ? formatNumId(stock.dip, 1) : "-"} vs DI- ${stock.dim !== null ? formatNumId(stock.dim, 1) : "-"} → <i>${adxAdvice}</i>`
  );
  lines.push(
    `• RSI(14): <b>${stock.rsi !== null ? formatNumId(stock.rsi, 1) : "-"}</b> | StochRSI: <b>${stock.srsi !== null && stock.srsi !== undefined ? formatNumId(stock.srsi, 1) : "-"}</b> | Vol: <b>${stock.vr !== null ? formatNumId(stock.vr, 2) + "x" : "-"}</b>`
  );
  lines.push("");
  lines.push("<i>Statistik historis bukan jaminan masa depan. Bukan saran investasi.</i>");

  return {
    text: lines.join("\n"),
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: market === "idx" ? "📈 Buka di Stockbit" : "📈 Buka Grafik TradingView",
            url: chartUrl,
          },
          { text: `📰 Berita ${stock.s}`, callback_data: `n:${market}:${stock.s}` },
        ],
        [{ text: "⬅️ Kembali ke daftar", callback_data: backCallback }],
      ],
    },
  };
}

// ============================================================================
// BERITA SAHAM (GOOGLE -> BING -> YAHOO FALLBACK)
// ============================================================================

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
  Accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5",
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
};
const NEWS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function newsSources(ticker, market) {
  const isIdx = market !== "us";
  const googleQuery = isIdx ? `${ticker} saham when:7d` : `${ticker} stock when:7d`;
  const googleParams = isIdx ? "hl=id&gl=ID&ceid=ID:id" : "hl=en-US&gl=US&ceid=US:en";
  const bingQuery = isIdx ? `${ticker} saham` : `${ticker} stock`;
  const bingParams = isIdx ? "setlang=id&cc=ID" : "setlang=en-US&cc=US";

  const list = [
    {
      name: "Google News",
      url: `https://news.google.com/rss/search?q=${encodeURIComponent(googleQuery)}&${googleParams}`,
    },
    {
      name: "Bing News",
      url: `https://www.bing.com/news/search?q=${encodeURIComponent(bingQuery)}&format=rss&${bingParams}`,
    },
  ];
  if (!isIdx) {
    list.push({
      name: "Yahoo Finance",
      url: `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(ticker)}&region=US&lang=en-US`,
    });
  }
  return list;
}

function hostnameOf(link) {
  try {
    return new URL(link).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
}

function formatWib(dateStr) {
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return "";
  try {
    return (
      d.toLocaleString("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      }) + " WIB"
    );
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
}

function normalizeTicker(raw) {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/^\$/, "")
    .replace(/\.JK$/, "");
}

function isTickerLike(text) {
  return /^\$?[A-Za-z]{1,5}([.-][A-Za-z]{1,2})?$/.test(String(text || "").trim());
}

function buildNewsMarketKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🇮🇩 Saham Indo", callback_data: "nm:idx" },
        { text: "🇺🇸 Saham AS", callback_data: "nm:us" },
      ],
      [{ text: "⬅️ Kembali", callback_data: "home" }],
    ],
  };
}

function parseRssItems(xml) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const pick = (tag) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
      return m ? decodeXmlEntities(m[1]).trim() : "";
    };
    let link = pick("link");
    if (link.includes("bing.com")) {
      const wrapped = link.match(/[?&]url=([^&]+)/);
      if (wrapped) {
        try {
          link = decodeURIComponent(wrapped[1]);
        } catch {}
      }
    }
    let title = pick("title");
    const source = pick("source") || pick("News:Source") || hostnameOf(link);
    if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(source.length + 3));
    }
    const pubDate = pick("pubDate");
    items.push({ title, link, source, pubDate, ts: new Date(pubDate).getTime() || 0 });
  }
  return items;
}

function cleanNewsItems(items, maxItems) {
  const now = Date.now();
  const recent = items.filter((it) => it.ts > 0 && now - it.ts <= NEWS_MAX_AGE_MS);
  const pool = recent.length > 0 ? recent : items;
  pool.sort((a, b) => b.ts - a.ts);

  const seen = new Set();
  const unique = [];
  for (const it of pool) {
    const key = it.title.toLowerCase().slice(0, 60);
    if (!it.title || !it.link || seen.has(key)) continue;
    seen.add(key);
    unique.push(it);
    if (unique.length >= maxItems) break;
  }
  return unique;
}

async function fetchFromSource(source) {
  const resp = await fetch(source.url, {
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return parseRssItems(await resp.text());
}

async function fetchStockNews(ticker, market, maxItems = 10) {
  const errors = [];
  for (const source of newsSources(ticker, market)) {
    try {
      const items = cleanNewsItems(await fetchFromSource(source), maxItems);
      if (items.length > 0) return { items, sourceName: source.name };
      errors.push(`${source.name}: kosong`);
    } catch (err) {
      errors.push(`${source.name}: ${err.message || err}`);
    }
  }
  if (errors.every((e) => e.endsWith(": kosong"))) return { items: [], sourceName: "-" };
  throw new Error(errors.join("; "));
}

function buildNewsMessage(ticker, market, items, sourceName = "Google/Bing News") {
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";
  const lines = [`📰 <b>Berita ${flag} ${escapeHtml(ticker)}</b> (7 hari terakhir)`, ""];

  if (items.length === 0) {
    lines.push("Tidak ditemukan berita dalam 7 hari terakhir.");
    lines.push("Pastikan kode saham benar, atau coba pilih pasar yang lain.");
  } else {
    items.forEach((it, idx) => {
      const meta = [it.source, formatWib(it.pubDate)].filter(Boolean).join(" • ");
      lines.push(
        `${idx + 1}. <a href="${escapeHtml(it.link)}">${escapeHtml(it.title)}</a>` +
          (meta ? `\n   <i>${escapeHtml(meta)}</i>` : "")
      );
    });
  }

  lines.push("");
  lines.push(
    `<i>Sumber: ${escapeHtml(sourceName)}. Bot tidak menilai isi berita, baca sendiri sebelum memutuskan. Bukan saran investasi.</i>`
  );
  return lines.join("\n");
}

function buildAfterNewsKeyboard(ticker, market) {
  const other = market === "us" ? "idx" : "us";
  const otherLabel = other === "us" ? "🇺🇸 Cari di berita AS" : "🇮🇩 Cari di berita Indo";
  return {
    inline_keyboard: [
      [
        { text: `🔍 Detail ${ticker}`, callback_data: `d:${market}:${ticker}:hub` },
        { text: otherLabel, callback_data: `n:${other}:${ticker}` },
      ],
      [
        { text: "📰 Saham lain", callback_data: "news" },
        { text: "🏠 Menu utama", callback_data: "home" },
      ],
    ],
  };
}

async function sendNews(env, chatId, ticker, market, editMessageId = null) {
  const t = normalizeTicker(ticker);
  if (!isTickerLike(t)) {
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      text: "⚠️ Kode saham tidak valid. Contoh: BBCA, TLKM, AAPL, NVDA.",
    });
    return;
  }
  await tgApi(env, "sendChatAction", { chat_id: chatId, action: "typing" });
  let text;
  try {
    const { items, sourceName } = await fetchStockNews(t, market);
    text = buildNewsMessage(t, market, items, sourceName);
  } catch (err) {
    text = `❌ Gagal mengambil berita ${escapeHtml(t)}: ${escapeHtml(String(err.message || err))}`;
  }
  const markup = buildAfterNewsKeyboard(t, market);
  if (editMessageId) {
    await tgApi(env, "editMessageText", {
      chat_id: chatId,
      message_id: editMessageId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: markup,
    });
  } else {
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: markup,
    });
  }
}

// ============================================================================
// MENU CUSTOM BEBAS & TELEGRAM API
// ============================================================================

function buildIndicatorKeyboard(market, bits, modeChar, streakCode, priceCode = "0", lb = "00") {
  const modeLabel = modeChar === "O" ? "OR" : "AND";
  const nextModeChar = modeChar === "O" ? "A" : "O";
  const flags = decodeFlags(lb);
  const toggleLiqLb = flags.toggleLiqLb;
  const toggleBiasLb = flags.toggleBiasLb;

  const rows = INDICATOR_KEYS.map((key, idx) => {
    const checked = bits[idx] === "1" ? "✅" : "⬜";
    const toggled = toggleBit(bits, idx);
    return [
      {
        text: `${checked} ${INDICATOR_LABELS[key]}`,
        callback_data: `m:${market}:${toggled}:${modeChar}:${streakCode}:${priceCode}:${flags.lb}`,
      },
    ];
  });

  const isDown = streakCode.startsWith("d");
  const isUp = streakCode.startsWith("u");
  const isOff = streakCode === "0";
  const downText = isDown ? `✅ 📉 Turun H-${streakCode.slice(1)}` : "📉 Turun H-n";
  const upText = isUp ? `✅ 📈 Naik H-${streakCode.slice(1)}` : "📈 Naik H-n";
  const offText = isOff ? "✅ ⛔ Nonaktif" : "⛔ Nonaktif";

  rows.push([
    {
      text: downText,
      callback_data: `m:${market}:${bits}:${modeChar}:${nextDirectionStreak(streakCode, "d")}:${priceCode}:${flags.lb}`,
    },
    {
      text: upText,
      callback_data: `m:${market}:${bits}:${modeChar}:${nextDirectionStreak(streakCode, "u")}:${priceCode}:${flags.lb}`,
    },
    {
      text: offText,
      callback_data: `m:${market}:${bits}:${modeChar}:0:${priceCode}:${flags.lb}`,
    },
  ]);

  rows.push([
    {
      text: `🔀 Mode: ${modeLabel}`,
      callback_data: `m:${market}:${bits}:${nextModeChar}:${streakCode}:${priceCode}:${flags.lb}`,
    },
    {
      text: flags.liqOnly ? "✅ Likuid saja" : "🌐 Semua saham",
      callback_data: `m:${market}:${bits}:${modeChar}:${streakCode}:${priceCode}:${toggleLiqLb}`,
    },
  ]);

  rows.push([
    {
      text: flags.biasOnly ? "✅ 🧭 Peluang Naik/Rebound: ON" : "⬜ 🧭 Peluang Naik/Rebound: OFF",
      callback_data: `m:${market}:${bits}:${modeChar}:${streakCode}:${priceCode}:${toggleBiasLb}`,
    },
  ]);

  rows.push([
    {
      text: `🏭 Sektor: ${formatSectorFilterLabel(flags.secCode)}`,
      callback_data: `sp:m:${market}:${bits}:${modeChar}:${streakCode}:${priceCode}:${flags.lb}`,
    },
  ]);

  const priceBtn = (val) => ({
    text: `${priceCode === val ? "✅ " : ""}${formatPriceFilterLabel(market, val)}`,
    callback_data: `m:${market}:${bits}:${modeChar}:${streakCode}:${val}:${flags.lb}`,
  });

  rows.push([priceBtn("0"), priceBtn("1")]);
  rows.push([priceBtn("2"), priceBtn("3")]);

  rows.push([
    {
      text: "🚀 Jalankan Scan Sekarang",
      callback_data: `p:${market}:${bits}:${modeChar}:${streakCode}:${priceCode}:${flags.lb}:0`,
    },
  ]);

  rows.push([
    flags.secCode !== "0"
      ? { text: "🏭 Menu Sektor", callback_data: `sh:${market}:${flags.secCode}` }
      : { text: "⬅️ Gaya Trading", callback_data: `hub:${market}` },
    { text: "🏠 Menu Utama", callback_data: "home" },
  ]);

  return { inline_keyboard: rows };
}

function buildIndicatorPrompt(market, state) {
  const marketTitle = market === "us" ? "🇺🇸 Saham AS (US)" : "🇮🇩 Saham Indo (IDX)";
  const activeText =
    state.selected.length > 0
      ? state.selected.map((k) => INDICATOR_LABELS[k]).join(", ")
      : "(Belum ada yang dipilih)";

  return (
    `⚙️ <b>Custom Screener — ${marketTitle}</b>\n\n` +
    `Pilih indikator, sektor, arah H-n, cakupan, &amp; rentang harga lalu tekan <b>Jalankan Scan Sekarang</b>:\n` +
    `• Indikator aktif: ${escapeHtml(activeText)}\n` +
    `• Sektor: <b>${escapeHtml(formatSectorFullName(state.secCode))}</b>\n` +
    `• Arah H-n: <b>${escapeHtml(formatStreakLabel(state.streakCode))}</b> <i>(klik lagi tombol Turun/Naik untuk H-1/H-2/H-3)</i>\n` +
    `• Mode gabungan: <b>${state.mode}</b>\n` +
    `• Cakupan saham: <b>${state.liqOnly ? "Hanya saham likuid" : "Semua saham (likuid + non-likuid)"}</b>\n` +
    `• Peluang Naik/Rebound saja: <b>${state.biasOnly ? "ON (Skor ≥ 56)" : "OFF"}</b>\n` +
    `• Rentang harga: <b>${escapeHtml(formatPriceFilterLabel(market, state.priceCode))}</b>`
  );
}

async function tgApi(env, method, payload) {
  const resp = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  return resp.json();
}

export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return new Response("Stock Screener Telegram Bot Worker is running.", {
        status: 200,
      });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const allowedId = String(env.ALLOWED_CHAT_ID || "").trim();

    if (update.message && update.message.chat) {
      const chatId = String(update.message.chat.id);
      if (allowedId && chatId !== allowedId) {
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: "⛔ Bot ini bersifat pribadi.",
        });
        return new Response("OK");
      }

      const text = (update.message.text || "").trim();
      const repliedText = update.message.reply_to_message?.text || "";
      const lower = text.toLowerCase();

      if (lower.startsWith("/start") || lower.startsWith("/menu") || lower.startsWith("/scan")) {
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: HOME_TEXT,
          parse_mode: "HTML",
          reply_markup: buildHomeKeyboard(),
        });
      } else if (lower.startsWith("/berita") || lower.startsWith("/news")) {
        const arg = text.split(/\s+/)[1] || "";
        const market = lower.startsWith("/news") ? "us" : "idx";
        if (!arg) {
          await tgApi(env, "sendMessage", {
            chat_id: chatId,
            text: market === "us" ? NEWS_PROMPT_US : NEWS_PROMPT_IDX,
            reply_markup: { force_reply: true, input_field_placeholder: "Kode saham" },
          });
        } else {
          await sendNews(env, chatId, arg, market);
        }
      } else if (repliedText.includes("[Berita IDX]")) {
        await sendNews(env, chatId, text, "idx");
      } else if (repliedText.includes("[Berita US]")) {
        await sendNews(env, chatId, text, "us");
      } else if (isTickerLike(text)) {
        const t = normalizeTicker(text);
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: `📰 Cari berita ${t} di pasar mana?`,
          reply_markup: {
            inline_keyboard: [
              [
                { text: "🇮🇩 Saham Indo", callback_data: `n:idx:${t}` },
                { text: "🇺🇸 Saham AS", callback_data: `n:us:${t}` },
              ],
            ],
          },
        });
      } else {
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text:
            "Ketik /start untuk menu gaya trading, scan saham, & cek berita.\n" +
            "Atau langsung: /berita BBCA (Indo) atau /news AAPL (AS).",
        });
      }
      return new Response("OK");
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      const chatId = String(cq.message?.chat?.id || cq.from?.id || "");
      const messageId = cq.message?.message_id;
      const data = cq.data || "";

      if (allowedId && chatId !== allowedId) {
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Akses ditolak.",
          show_alert: true,
        });
        return new Response("OK");
      }

      if (data === "home") {
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: HOME_TEXT,
          parse_mode: "HTML",
          reply_markup: buildHomeKeyboard(),
        });
        return new Response("OK");
      }

      if (data === "news") {
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: "📰 <b>Cek Berita Saham</b>\n\nPilih pasar sahamnya dulu:",
          parse_mode: "HTML",
          reply_markup: buildNewsMarketKeyboard(),
        });
        return new Response("OK");
      }

      if (data.startsWith("nm:")) {
        const newsMarket = data.split(":")[1] === "us" ? "us" : "idx";
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: newsMarket === "us" ? NEWS_PROMPT_US : NEWS_PROMPT_IDX,
          reply_markup: { force_reply: true, input_field_placeholder: "Kode saham" },
        });
        return new Response("OK");
      }

      if (data.startsWith("n:")) {
        const [, newsMarket, ticker] = data.split(":");
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: `🔎 Mencari berita ${ticker}...`,
        });
        await sendNews(env, chatId, ticker, newsMarket === "us" ? "us" : "idx", messageId);
        return new Response("OK");
      }

      const parts = data.split(":");
      const action = parts[0];

      // Hub Gaya Trading: hub:<market>
      if (action === "hub") {
        const market = parts[1] === "us" ? "us" : "idx";
        const view = buildHubView(market);
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: view.text,
          parse_mode: "HTML",
          reply_markup: view.reply_markup,
        });
        return new Response("OK");
      }

      // Radar Kekuatan 11 Sektor: sec:<market>
      if (action === "sec") {
        const market = parts[1] === "us" ? "us" : "idx";
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "🏭 Memuat Radar 11 Sektor...",
        });
        try {
          const { snapshot, profiles } = await fetchSnapshotWithSectors(env, market);
          const view = buildSectorRadarView(snapshot, profiles, market);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "home" }]] },
          });
        }
        return new Response("OK");
      }

      // Hub Analisa 1 Sektor: sh:<market>:<secCode>
      if (action === "sh") {
        const market = parts[1] === "us" ? "us" : "idx";
        const secCode = SECTOR_BY_CODE[parts[2]] ? parts[2] : "1";
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        try {
          const { snapshot, profiles } = await fetchSnapshotWithSectors(env, market);
          const view = buildSectorHubView(snapshot, profiles, market, secCode);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "home" }]] },
          });
        }
        return new Response("OK");
      }

      // Pemilih Sektor 1-Klik: sp:<kind>:...
      if (action === "sp") {
        const view = buildSectorPickerView(parts);
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: view.text,
          parse_mode: "HTML",
          reply_markup: view.reply_markup,
        });
        return new Response("OK");
      }

      // Menu Live Intraday, BSJP & Watchlist Pagi (IDX): live:idx
      if (action === "live") {
        const view = buildLiveMenuView();
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: view.text,
          parse_mode: "HTML",
          reply_markup: view.reply_markup,
        });
        return new Response("OK");
      }

      // Watchlist Pantau Pagi (Instan dr snapshot):
      // - wl:idx:<priceCode>:<liqFlag>:<page> (atau format lama wl:idx:<priceCode>:<page>)
      if (action === "wl") {
        const priceCode = normalizePriceCode(parts[2]);
        const hasLiqPart = parts.length >= 5;
        const liqOnly = hasLiqPart ? parts[3] === "1" : false;
        const page = Number(hasLiqPart ? parts[4] || 0 : parts[3] || 0);
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⚡ Menyusun Watchlist Pagi...",
        });
        try {
          const snapshot = await fetchSnapshot(env, "idx");
          const view = buildWatchlistView(snapshot, priceCode, page, false, liqOnly);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "home" }]] },
          });
        }
        return new Response("OK");
      }

      // Menu BSJP Custom: bsjp:<5bits>:<valCode>:<priceCode>
      if (action === "bsjp") {
        const state = decodeBsjpOpts(parts[1], parts[2], parts[3]);
        const view = buildBsjpMenuView(state);
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: view.text,
          parse_mode: "HTML",
          reply_markup: view.reply_markup,
        });
        return new Response("OK");
      }

      // Jalankan Scan Live BSJP Custom: bsjpr:<5bits>:<valCode>:<priceCode>
      if (action === "bsjpr") {
        const state = decodeBsjpOpts(parts[1], parts[2], parts[3]);
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "🚀 Memicu scan live BSJP...",
        });
        try {
          await triggerIntradayWorkflow(env, "bsjp", "manual", messageId, state.optsStr);
          const filterNote = formatBsjpActiveSummary(state).map(escapeHtml).join(" • ");
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text:
              `⏳ <b>🌅 Scan Live BSJP sedang berjalan...</b>\n\n` +
              `Filter: <i>${filterNote}</i>\n\n` +
              `Bot sedang mengunduh harga intraday semua saham IDX (~860 saham) secara live.\n` +
              `Pesan ini akan langsung berubah menjadi hasil scan dalam ±45–75 detik.`,
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "⚙️ Ubah Filter BSJP", callback_data: `bsjp:${state.optsStr}` },
                  { text: "⚡ Menu Live & BSJP", callback_data: "live:idx" },
                ],
              ],
            },
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "⚙️ Ubah Filter BSJP", callback_data: `bsjp:${state.optsStr}` },
                  { text: "⚡ Menu Live & BSJP", callback_data: "live:idx" },
                ],
              ],
            },
          });
        }
        return new Response("OK");
      }

      // Jalankan Scan Live Intraday via GitHub Actions: lr:<mode>
      if (action === "lr") {
        const liveMode = parts[1];
        const modeTitles = {
          bsjp: "🌅 Scan Live BSJP Sore",
          opening: "⚡ Scan Live Awal Sesi / Momentum",
          open_low: "🟢 Scan Live Open = Low",
        };
        if (!modeTitles[liveMode]) {
          await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Mode tidak valid." });
          return new Response("OK");
        }
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "🚀 Memicu scan live IDX...",
        });
        try {
          await triggerIntradayWorkflow(env, liveMode, "manual", messageId);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text:
              `⏳ <b>${modeTitles[liveMode]} sedang berjalan...</b>\n\n` +
              `Bot sedang mengunduh harga intraday semua saham IDX (~860 saham) secara live.\n` +
              `Pesan ini akan langsung berubah menjadi hasil scan dalam ±45–75 detik.`,
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "⚡ Menu Live & BSJP", callback_data: "live:idx" },
                  { text: "🏠 Menu Utama", callback_data: "home" },
                ],
              ],
            },
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "⚡ Menu Live & BSJP", callback_data: "live:idx" },
                  { text: "🏠 Menu Utama", callback_data: "home" },
                ],
              ],
            },
          });
        }
        return new Response("OK");
      }

      // Pulihkan daftar hasil scan Live Intraday terakhir: lv:<mode>
      if (action === "lv") {
        const liveMode = parts[1] || "bsjp";
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "↩️ Kembali ke daftar scan...",
        });
        try {
          const cached = await fetchLiveCache(env, liveMode);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: cached.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: cached.reply_markup,
          });
        } catch {
          const view = buildLiveMenuView();
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `ℹ️ <i>Daftar scan ${escapeHtml(liveMode.toUpperCase())} belum tersimpan di cache. Silakan jalankan scan ulang.</i>\n\n${view.text}`,
            parse_mode: "HTML",
            reply_markup: view.reply_markup,
          });
        }
        return new Response("OK");
      }

      // Preset Gaya Trading (1 klik): pr:<market>:<presetId>:<priceCode>:<lb>:<page>
      if (action === "pr") {
        const market = parts[1] === "us" ? "us" : "idx";
        const presetId = parts[2] || "sd";
        const priceCode = normalizePriceCode(parts[3]);
        const lbRaw = parts[4] || "00";
        const page = Number(parts[5] || 0);

        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⚡ Membaca cache...",
        });
        try {
          const { snapshot, profiles } = await fetchSnapshotWithSectors(env, market);
          const view = buildPresetResultView(snapshot, market, presetId, priceCode, lbRaw, page, profiles);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "home" }]] },
          });
        }
        return new Response("OK");
      }

      // Menu Template Pak Purbaya: pb:<market>:<4bits>:<modeChar>:<priceCode>:<lb>
      if (action === "pb") {
        const market = parts[1] === "us" ? "us" : "idx";
        const state = decodePurbayaState(parts[2], parts[3], parts[4], parts[5]);
        const view = buildPurbayaMenuView(market, state);
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: view.text,
          parse_mode: "HTML",
          reply_markup: view.reply_markup,
        });
        return new Response("OK");
      }

      // Hasil Scan Pak Purbaya: pbr:<market>:<4bits>:<modeChar>:<priceCode>:<lb>:<page>
      if (action === "pbr") {
        const market = parts[1] === "us" ? "us" : "idx";
        const state = decodePurbayaState(parts[2], parts[3], parts[4], parts[5]);
        const page = Number(parts[6] || 0);

        if (state.selected.length === 0) {
          await tgApi(env, "answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "⚠️ Pilih minimal 1 indikator Pak Purbaya terlebih dahulu!",
            show_alert: true,
          });
          return new Response("OK");
        }

        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⚡ Membaca cache...",
        });
        try {
          const { snapshot, profiles } = await fetchSnapshotWithSectors(env, market);
          const view = buildPurbayaResultView(snapshot, market, state, page, profiles);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "home" }]] },
          });
        }
        return new Response("OK");
      }

      // Menu Custom Bebas: m:<market>:<bits>:<mode>:<streakCode>:<priceCode>:<lb>
      if (action === "m") {
        const market = parts[1] === "us" ? "us" : "idx";
        const state = decodeCustomState(parts[2], parts[3], parts[4], parts[5], parts[6]);
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: buildIndicatorPrompt(market, state),
          parse_mode: "HTML",
          reply_markup: buildIndicatorKeyboard(
            market,
            state.bits,
            state.modeChar,
            state.streakCode,
            state.priceCode,
            state.lb
          ),
        });
        return new Response("OK");
      }

      // Hasil Scan Custom Bebas: p:<market>:<bits>:<mode>:<streakCode>:<priceCode>:<lb>:<page>
      if (action === "p") {
        const market = parts[1] === "us" ? "us" : "idx";
        const state = decodeCustomState(parts[2], parts[3], parts[4], parts[5], parts[6]);
        const page = Number(parts[7] || 0);

        if (state.selected.length === 0) {
          await tgApi(env, "answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "⚠️ Pilih minimal 1 indikator terlebih dahulu!",
            show_alert: true,
          });
          return new Response("OK");
        }

        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⚡ Membaca cache...",
        });
        try {
          const { snapshot, profiles } = await fetchSnapshotWithSectors(env, market);
          const view = buildScanResultView(snapshot, market, state, page, profiles);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "home" }]] },
          });
        }
        return new Response("OK");
      }

      // Detail Saham:
      // - d:<market>:<short>:pr:<presetId>:<priceCode>:<lb>:<page>
      // - d:<market>:<short>:pb:<4bits><modeChar>:<priceCode>:<lb>:<page>
      // - d:<market>:<short>:c:<bits><modeChar><streakCode>:<priceCode>:<lb>:<page>
      if (action === "d") {
        const market = parts[1] === "us" ? "us" : "idx";
        const shortCode = parts[2];
        const kind = parts[3];
        let backCallback = `hub:${market}`;

        if (kind === "hub") {
          backCallback = `hub:${market}`;
        } else if (kind === "lv") {
          backCallback = `lv:${parts[4] || "bsjp"}`;
        } else if (kind === "wl") {
          backCallback =
            parts.length >= 7
              ? `wl:${market}:${parts[4] || "0"}:${parts[5] || "0"}:${parts[6] || "0"}`
              : `wl:${market}:${parts[4] || "0"}:0:${parts[5] || "0"}`;
        } else if (kind === "pr") {
          backCallback = `pr:${market}:${parts[4]}:${parts[5]}:${parts[6]}:${parts[7]}`;
        } else if (kind === "pb") {
          const pbPack = String(parts[4] || "1110A");
          const bits = pbPack.slice(0, 4);
          const modeChar = pbPack.slice(4, 5) || "A";
          backCallback = `pbr:${market}:${bits}:${modeChar}:${parts[5]}:${parts[6]}:${parts[7]}`;
        } else if (kind === "c") {
          const cPack = String(parts[4] || "1000Ad1");
          const m = cPack.match(/^([01]{3,4})([AO])(.+)$/);
          const bits = m ? m[1].padEnd(4, "0") : "1000";
          const modeChar = m ? m[2] : "A";
          const streakCode = m ? m[3] : "d1";
          backCallback = `p:${market}:${bits}:${modeChar}:${streakCode}:${parts[5]}:${parts[6]}:${parts[7]}`;
        }

        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        try {
          const [snapshot, profiles] = await Promise.all([
            fetchSnapshot(env, market),
            fetchProfiles(env, market),
          ]);
          const view = buildStockDetailView(snapshot, profiles, market, shortCode, backCallback);
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: view.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: view.reply_markup,
          });
        } catch (err) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ ${escapeHtml(String(err.message || err))}`,
            parse_mode: "HTML",
          });
        }
        return new Response("OK");
      }
    }

    return new Response("OK");
  },

  async scheduled(event, env, ctx) {
    const allowedId = String(env.ALLOWED_CHAT_ID || "").trim();
    if (!allowedId) return;

    const cron = String(event?.cron || "").trim();
    try {
      if (cron.startsWith("15 1 ")) {
        // 08:15 WIB Senin-Jumat: Watchlist Pantau Pagi instan dr snapshot_idx.json
        const snapshot = await fetchSnapshot(env, "idx");
        const view = buildWatchlistView(snapshot, "0", 0, true);
        await tgApi(env, "sendMessage", {
          chat_id: allowedId,
          text: view.text,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          reply_markup: view.reply_markup,
        });
      } else if (cron.startsWith("20 2 ")) {
        // 09:20 WIB Senin-Jumat: Alert Awal Sesi IDX
        await triggerIntradayWorkflow(env, "opening", "auto");
      } else if (cron.startsWith("20 8 ")) {
        // 15:20 WIB Senin-Jumat: Alert BSJP Sore IDX
        await triggerIntradayWorkflow(env, "bsjp", "auto");
      }
    } catch (err) {
      await tgApi(env, "sendMessage", {
        chat_id: allowedId,
        text: `⚠️ Gagal menjalankan jadwal otomatis (${escapeHtml(cron)}): ${escapeHtml(String(err.message || err))}`,
        parse_mode: "HTML",
      });
    }
  },
};
