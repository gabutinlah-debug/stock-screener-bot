// Cloudflare Worker untuk Bot Telegram Interaktif Screener Saham IDX & US
// Membaca cache snapshot harian (< 1 detik!), lengkap dengan pagination, Detail per saham,
// tombol pindah AND/OR cepat, link TradingView, dan Cek Berita Saham.
//
// Secrets/Variables di Cloudflare Worker Settings -> Variables and Secrets:
// - TELEGRAM_TOKEN   : Token bot dari @BotFather
// - ALLOWED_CHAT_ID  : Chat ID Telegram Anda
// - GITHUB_TOKEN     : Fine-grained PAT (Contents: Read-only, Actions: Read and write)
// - GITHUB_REPO      : contoh "adamaja29/stock-screener-bot"

const INDICATOR_KEYS = ["ma_pullback", "rsi_oversold", "volume_spike"];
const INDICATOR_LABELS = {
  ma_pullback: "MA Pullback",
  rsi_oversold: "RSI Oversold (<35)",
  volume_spike: "Volume Spike (>1.5x)",
};
const PRICE_OPTIONS = ["0", "100", "500", "1000"];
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

// Cache snapshot di memori worker selama 60 detik agar pindah halaman & Detail instan
const SNAPSHOT_CACHE = new Map();
const SNAPSHOT_TTL_MS = 60 * 1000;

function decodeState(mask, modeChar, streakStr, maxPriceStr, fltStr) {
  const bits = (mask || "100").padEnd(3, "0").slice(0, 3);
  const selected = INDICATOR_KEYS.filter((_, idx) => bits[idx] === "1");
  const mode = modeChar === "O" ? "OR" : "AND";
  const streak = ["1", "2", "3"].includes(streakStr) ? streakStr : "1";
  const maxPrice = PRICE_OPTIONS.includes(String(maxPriceStr || "0"))
    ? String(maxPriceStr || "0")
    : "0";
  const flt = fltStr === "0" ? "0" : "1";
  return {
    bits,
    selected,
    mode,
    modeChar: mode === "OR" ? "O" : "A",
    streak,
    maxPrice,
    flt,
    filterOn: flt === "1",
  };
}

function toggleBit(bits, index) {
  const arr = bits.split("");
  arr[index] = arr[index] === "1" ? "0" : "1";
  return arr.join("");
}

function nextStreak(streak) {
  if (streak === "1") return "2";
  if (streak === "2") return "3";
  return "1";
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
  if (currency === "Rp") return `Rp ${formatNumId(price, 0)}`;
  return `${currency}${formatNumId(price, 2)}`;
}

function formatShortPrice(price, currency) {
  if (currency === "Rp") return formatNumId(price, 0);
  return `${currency}${formatNumId(price, 2)}`;
}

function formatDateId(dateStr) {
  if (!dateStr || dateStr.length < 10) return dateStr || "-";
  const [y, m, d] = dateStr.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${HARI_ID[dt.getUTCDay()]}, ${d} ${BULAN_ID[m]} ${y}`;
}

function tradingViewUrl(shortCode, market) {
  return market === "idx"
    ? `https://www.tradingview.com/chart/?symbol=IDX:${encodeURIComponent(shortCode)}`
    : `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(shortCode)}`;
}

function formatPriceFilterLabel(market, maxPrice) {
  if (maxPrice === "0") return "Semua harga";
  const curr = market === "us" ? "$" : "Rp ";
  const num = maxPrice === "1000" ? "1.000" : maxPrice;
  return `< ${curr}${num}`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildHomeKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🇮🇩 Scan Saham Indo (IDX)", callback_data: "m:idx:100:A:1:0:1" },
        { text: "🇺🇸 Scan Saham AS (US)", callback_data: "m:us:100:A:1:0:1" },
      ],
      [{ text: "📰 Cek Berita Saham", callback_data: "news" }],
    ],
  };
}

const HOME_TEXT =
  "👋 <b>Screener Saham IDX &amp; US</b>\n\n" +
  "Pilih pasar yang ingin di-scan (hasil instan dari cache harian), atau cek berita sebuah saham:";

const NEWS_PROMPT_IDX = "📰 [Berita IDX] Ketik kode saham Indonesia (contoh: BBCA):";
const NEWS_PROMPT_US = "📰 [Berita US] Ketik kode saham AS (contoh: AAPL):";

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

// ============================================================================
// CACHE SNAPSHOT & EVALUASI SINYAL INSTAN (TAHAP 1, 2, 3)
// ============================================================================

async function fetchSnapshot(env, market) {
  const key = market === "us" ? "us" : "idx";
  const cached = SNAPSHOT_CACHE.get(key);
  if (cached && Date.now() - cached.ts < SNAPSHOT_TTL_MS) {
    return cached.data;
  }

  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/cache/snapshot_${key}.json?ref=main`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github.raw",
      "User-Agent": "stock-screener-telegram-worker",
    },
  });
  if (!resp.ok) {
    throw new Error(
      `Gagal membaca cache snapshot_${key}.json (HTTP ${resp.status}). Pastikan cache harian sudah pernah dijalankan & PAT punya izin Contents: Read-only.`
    );
  }
  const data = await resp.json();
  SNAPSHOT_CACHE.set(key, { ts: Date.now(), data });
  return data;
}

function evaluateStock(stock, state, settings) {
  if (!stock || !stock.liq) return null;
  const close = Number(stock.c);
  const sma21 = Number(stock.m21);
  if (!close || !sma21 || close <= 0 || sma21 <= 0) return null;

  // Tahap 1 #1: wajib Close < SMA 21
  if (close >= sma21) return null;

  // Filter batas harga
  const maxPrice = Number(state.maxPrice || 0);
  if (maxPrice > 0 && close >= maxPrice) return null;

  const minMaAbove = Number(settings.min_ma_above ?? 3);
  const minDownStreak = Number(state.streak || 1);
  const rsiThreshold = Number(settings.rsi_threshold ?? 35);
  const volMult = Number(settings.vol_multiplier ?? 1.5);

  const checks = {
    ma_pullback: Number(stock.mb) >= minMaAbove && Number(stock.ds) >= minDownStreak,
    rsi_oversold: stock.rsi !== null && stock.rsi !== undefined && Number(stock.rsi) < rsiThreshold,
    volume_spike: stock.vr !== null && stock.vr !== undefined && Number(stock.vr) > volMult,
  };

  const triggered = state.selected.filter((k) => checks[k]);
  const passesAnd = state.selected.length > 0 && triggered.length === state.selected.length;
  const passesOr = triggered.length > 0;
  if (!passesAnd && !passesOr) return null;

  // Hitung TP, SL (2x ATR14), potensi untung bersih, dan R:R
  const fee = Number(settings.total_fee_pct ?? 0.004);
  const atrMult = Number(settings.atr_sl_multiplier ?? 2.0);
  const tp = sma21;
  const grossTpPct = ((tp - close) / close) * 100.0;
  const netTpPct = grossTpPct - fee * 100.0;
  const atr = stock.atr !== null && stock.atr !== undefined ? Number(stock.atr) : null;
  const sl = atr && atr > 0 ? Math.max(0.01, close - atrMult * atr) : Math.max(0.01, close * 0.93);
  const risk = close - sl;
  const reward = tp - close;
  const rr = risk > 0 && reward > 0 ? reward / risk : 0;

  // Tahap 1 #6: Filter kualitas sinyal (3-15% net profit & R:R >= 1,5) — bisa On/Off dari tombol Telegram
  if (state.filterOn && settings.filters_enabled !== false) {
    const minNet = Number(settings.min_net_profit_pct ?? 3.0);
    const maxNet = Number(settings.max_net_profit_pct ?? 15.0);
    const minRr = Number(settings.min_rr ?? 1.5);
    if (netTpPct < minNet || netTpPct > maxNet || rr < minRr) return null;
  }

  // Tahap 1 #8: Skor untuk mengurutkan (jarak ke SMA21, RSI rendah, volume spike, streak turun)
  const distSma21Pct = ((close - sma21) / sma21) * 100.0;
  let score = Math.min(Math.max(0, -distSma21Pct), 15.0) * 2.0;
  if (stock.rsi !== null && stock.rsi !== undefined) {
    score += Math.max(0, 50.0 - Number(stock.rsi)) * 0.8;
  }
  if (stock.vr !== null && stock.vr !== undefined && Number(stock.vr) > 1.0) {
    score += Math.min(Number(stock.vr) - 1.0, 2.0) * 10.0;
  }
  score += Math.min(Math.max(Number(stock.ds || 0), 0), 5) * 3.0;

  return {
    ...stock,
    tp,
    sl,
    netTpPct,
    rr,
    distSma21Pct,
    score: Math.round(score * 100) / 100,
    triggered,
    passesAnd,
    passesOr,
  };
}

function scanSnapshot(snapshot, state) {
  const settings = snapshot.settings || {};
  const andList = [];
  const orList = [];

  for (const stock of snapshot.stocks || []) {
    try {
      const evaluated = evaluateStock(stock, state, settings);
      if (!evaluated) continue;
      if (evaluated.passesAnd) andList.push(evaluated);
      if (evaluated.passesOr) orList.push(evaluated);
    } catch {
      // Lewati saham yang gagal dihitung agar tidak menggagalkan seluruh scan
    }
  }

  andList.sort((a, b) => b.score - a.score);
  orList.sort((a, b) => b.score - a.score);

  const activeList = state.mode === "OR" ? orList : andList;
  return {
    activeList,
    andCount: andList.length,
    orCount: orList.length,
  };
}

function buildScanResultView(snapshot, market, state, page) {
  const { activeList, andCount, orCount } = scanSnapshot(snapshot, state);
  const currency = snapshot.currency || (market === "us" ? "$" : "Rp");
  const total = activeList.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * PAGE_SIZE;
  const pageItems = activeList.slice(start, start + PAGE_SIZE);
  const settings = snapshot.settings || {};
  const warnLimit = Number(settings.many_signals_warning_threshold ?? 15);

  const indLabels = state.selected.map((k) => INDICATOR_LABELS[k] || k).join(", ");
  const dateHeader = formatDateId(snapshot.as_of_date);
  const flag = market === "us" ? "🇺🇸" : "🇮🇩";

  const fltStatus = state.filterOn ? "ON (3–15% &amp; R:R ≥1,5)" : "OFF";
  const lines = [
    `📊 <b>SCREENER ${flag} ${market.toUpperCase()}</b>`,
    `Data penutupan <b>${escapeHtml(dateHeader)}</b>`,
    `Indikator (<b>${state.mode}</b>): ${escapeHtml(indLabels)} | Harga: ${escapeHtml(formatPriceFilterLabel(market, state.maxPrice))}`,
    `Filter TP/R:R: <b>${fltStatus}</b> | Dipindai: ${snapshot.valid_count}/${snapshot.total_universe} | Likuid: ${snapshot.liquid_count}`,
    "",
  ];

  if (total > warnLimit) {
    lines.push(
      `⚠️ <b>Peringatan:</b> banyak sinyal serentak (${total} saham), pasar mungkin sedang turun.`
    );
    lines.push("");
  }

  if (total === 0) {
    lines.push(
      state.filterOn
        ? "ℹ️ Tidak ada saham yang lolos filter TP (3–15%) / R:R (≥1,5) saat ini."
        : "ℹ️ Tidak ada saham yang lolos kriteria indikator saat ini."
    );
    if (state.filterOn) {
      lines.push("💡 Tekan tombol <b>Filter TP/R:R: ON</b> di bawah untuk mematikan filter ketat dan melihat semua saham yang lolos indikator.");
    } else if (state.mode === "AND" && orCount > 0) {
      lines.push(`💡 Coba tekan tombol pindah ke mode <b>OR (${orCount} saham)</b> di bawah.`);
    }
  } else {
    lines.push(
      `🟢 <b>LOLOS: ${total} saham</b> (hal ${safePage + 1}/${totalPages}, urut skor tertinggi)`
    );
    pageItems.forEach((it, idx) => {
      const rank = start + idx + 1;
      const tv = tradingViewUrl(it.s, market);
      const closeStr = formatPriceId(it.c, currency);
      const tpStr = formatShortPrice(it.tp, currency);
      const slStr = formatShortPrice(it.sl, currency);
      const netSign = it.netTpPct >= 0 ? "+" : "";
      const netStr = formatNumId(it.netTpPct, 1);
      const rrStr = formatNumId(it.rr, 1);
      const gapTag = it.gap ? " ⚠️bolong" : "";
      lines.push(
        `${rank}. <a href="${tv}"><b>${escapeHtml(it.s)}</b></a> | ${closeStr} | ` +
          `turun ${it.ds} hari | TP ${tpStr} (${netSign}${netStr}%) | SL ${slStr} | R:R ${rrStr}${gapTag}`
      );
    });
  }

  if (snapshot.gap_count > 0) {
    lines.push("");
    lines.push(`<i>Catatan: ${snapshot.gap_count} saham di cache punya data bolong (ditandai ⚠️bolong jika lolos).</i>`);
  }
  lines.push("");
  lines.push("<i>Klik nama saham untuk grafik TradingView, atau tekan tombol Detail di bawah. Bukan saran investasi.</i>");

  // Susun keyboard: tombol Detail per saham (maks 5/baris), pagination, pindah AND/OR, toggle Filter TP/R:R, ubah filter
  const kb = [];

  for (let i = 0; i < pageItems.length; i += 5) {
    kb.push(
      pageItems.slice(i, i + 5).map((it) => ({
        text: `🔍 ${it.s}`,
        callback_data: `d:${market}:${it.s}:${state.bits}:${state.modeChar}:${state.streak}:${state.maxPrice}:${state.flt}:${safePage}`,
      }))
    );
  }

  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) {
      nav.push({
        text: "⬅️ Sebelumnya",
        callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streak}:${state.maxPrice}:${state.flt}:${safePage - 1}`,
      });
    }
    if (safePage + 1 < totalPages) {
      nav.push({
        text: "Lihat selanjutnya ➡️",
        callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streak}:${state.maxPrice}:${state.flt}:${safePage + 1}`,
      });
    }
    if (nav.length > 0) kb.push(nav);
  }

  // Tahap 3 #6: Tombol cepat pindah mode AND/OR dengan jumlah lolos di tiap mode
  const otherModeChar = state.mode === "OR" ? "A" : "O";
  const andTag = state.mode === "AND" ? "✅ AND" : "AND";
  const orTag = state.mode === "OR" ? "✅ OR" : "OR";
  kb.push([
    {
      text: `🔀 ${andTag}: ${andCount} saham | ${orTag}: ${orCount} saham`,
      callback_data: `p:${market}:${state.bits}:${otherModeChar}:${state.streak}:${state.maxPrice}:${state.flt}:0`,
    },
  ]);

  // Tombol cepat On/Off Filter TP (3-15%) & R:R (>=1,5)
  const nextFlt = state.filterOn ? "0" : "1";
  kb.push([
    {
      text: state.filterOn
        ? "✅ Filter TP/R:R: ON (klik untuk matikan)"
        : "⬜ Filter TP/R:R: OFF (klik untuk aktifkan)",
      callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streak}:${state.maxPrice}:${nextFlt}:0`,
    },
  ]);

  kb.push([
    {
      text: "⚙️ Ubah Filter",
      callback_data: `m:${market}:${state.bits}:${state.modeChar}:${state.streak}:${state.maxPrice}:${state.flt}`,
    },
    { text: "🏠 Menu Utama", callback_data: "home" },
  ]);

  return {
    text: lines.join("\n"),
    reply_markup: { inline_keyboard: kb },
  };
}

function buildStockDetailView(snapshot, market, shortCode, state, backPage) {
  const stock = (snapshot.stocks || []).find((s) => s.s === shortCode);
  const currency = snapshot.currency || (market === "us" ? "$" : "Rp");
  const settings = snapshot.settings || {};

  if (!stock) {
    return {
      text: `❌ Data detail untuk <b>${escapeHtml(shortCode)}</b> tidak ditemukan di cache.`,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "⬅️ Kembali ke daftar",
              callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streak}:${state.maxPrice}:${state.flt}:${backPage}`,
            },
          ],
        ],
      },
    };
  }

  const close = Number(stock.c);
  const tp = Number(stock.m21);
  const fee = Number(settings.total_fee_pct ?? 0.004);
  const atrMult = Number(settings.atr_sl_multiplier ?? 2.0);
  const atr = stock.atr !== null && stock.atr !== undefined ? Number(stock.atr) : null;
  const sl = atr && atr > 0 ? Math.max(0.01, close - atrMult * atr) : Math.max(0.01, close * 0.93);
  const netTpPct = ((tp - close) / close - fee) * 100.0;
  const risk = close - sl;
  const reward = tp - close;
  const rr = risk > 0 && reward > 0 ? reward / risk : 0;
  const tv = tradingViewUrl(stock.s, market);

  const lines = [
    `🔍 <b>DETAIL ${escapeHtml(stock.s)}</b> (${market.toUpperCase()})`,
    `Data terakhir: <b>${escapeHtml(formatDateId(stock.d))}</b>${stock.gap ? " ⚠️ <i>(ada data bolong)</i>" : ""}`,
    "",
    `• Close terakhir: <b>${formatPriceId(close, currency)}</b>`,
    `• Target TP (SMA 21): <b>${formatPriceId(tp, currency)}</b> (+${formatNumId(netTpPct, 1)}% bersih setelah fee ${formatNumId(fee * 100, 1)}%)`,
    `• Stop Loss (2×ATR14): <b>${formatPriceId(sl, currency)}</b>${atr ? ` (ATR14: ${formatShortPrice(atr, currency)})` : ""}`,
    `• Risk:Reward (R:R): <b>${formatNumId(rr, 2)}</b>`,
    "",
    `📈 <b>Rata-rata Harga (MA):</b>`,
    `• 1 minggu (SMA 5): ${formatPriceId(stock.m5, currency)}`,
    `• 1 bulan (SMA 21): ${formatPriceId(stock.m21, currency)}`,
    `• 3 bulan (SMA 63): ${formatPriceId(stock.m63, currency)}`,
    `• 1 tahun (SMA 252): ${formatPriceId(stock.m252, currency)}`,
    `• Posisi: di bawah <b>${stock.mb}/4 MA</b> | Turun beruntun: <b>${stock.ds} hari</b>`,
    "",
    `📊 <b>Indikator Lain:</b>`,
    `• RSI(14): <b>${stock.rsi !== null ? formatNumId(stock.rsi, 1) : "-"}</b>`,
    `• Volume vs rata² 20h: <b>${stock.vr !== null ? formatNumId(stock.vr, 2) + "x" : "-"}</b>`,
    "",
    "<i>Bukan saran investasi.</i>",
  ];

  return {
    text: lines.join("\n"),
    reply_markup: {
      inline_keyboard: [
        [
          { text: "📈 Buka Grafik TradingView", url: tv },
          { text: `📰 Berita ${stock.s}`, callback_data: `n:${market}:${stock.s}` },
        ],
        [
          {
            text: "⬅️ Kembali ke daftar",
            callback_data: `p:${market}:${state.bits}:${state.modeChar}:${state.streak}:${state.maxPrice}:${backPage}`,
          },
        ],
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
      [{ text: otherLabel, callback_data: `n:${other}:${ticker}` }],
      [
        { text: "📰 Saham lain", callback_data: "news" },
        { text: "🏠 Menu utama", callback_data: "home" },
      ],
    ],
  };
}

async function sendNews(env, chatId, ticker, market) {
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
  await tgApi(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: buildAfterNewsKeyboard(t, market),
  });
}

// ============================================================================
// MENU FILTER & TELEGRAM API
// ============================================================================

function buildIndicatorKeyboard(market, bits, modeChar, streak, maxPrice = "0", flt = "1") {
  const modeLabel = modeChar === "O" ? "OR" : "AND";
  const nextModeChar = modeChar === "O" ? "A" : "O";
  const nextFlt = flt === "1" ? "0" : "1";

  const rows = INDICATOR_KEYS.map((key, idx) => {
    const checked = bits[idx] === "1" ? "✅" : "⬜";
    const toggled = toggleBit(bits, idx);
    return [
      {
        text: `${checked} ${INDICATOR_LABELS[key]}`,
        callback_data: `m:${market}:${toggled}:${modeChar}:${streak}:${maxPrice}:${flt}`,
      },
    ];
  });

  rows.push([
    {
      text: `🔀 Mode: ${modeLabel}`,
      callback_data: `m:${market}:${bits}:${nextModeChar}:${streak}:${maxPrice}:${flt}`,
    },
    {
      text: `📉 Min Turun: ${streak} hari`,
      callback_data: `m:${market}:${bits}:${modeChar}:${nextStreak(streak)}:${maxPrice}:${flt}`,
    },
  ]);

  rows.push([
    {
      text: flt === "1" ? "✅ Filter TP (3–15%) & R:R (≥1,5): ON" : "⬜ Filter TP (3–15%) & R:R (≥1,5): OFF",
      callback_data: `m:${market}:${bits}:${modeChar}:${streak}:${maxPrice}:${nextFlt}`,
    },
  ]);

  const priceBtn = (val) => ({
    text: `${maxPrice === val ? "✅ " : ""}${formatPriceFilterLabel(market, val)}`,
    callback_data: `m:${market}:${bits}:${modeChar}:${streak}:${val}:${flt}`,
  });

  rows.push([priceBtn("0"), priceBtn("100")]);
  rows.push([priceBtn("500"), priceBtn("1000")]);

  rows.push([
    {
      text: "🚀 Jalankan Scan Sekarang",
      callback_data: `p:${market}:${bits}:${modeChar}:${streak}:${maxPrice}:${flt}:0`,
    },
  ]);

  rows.push([{ text: "⬅️ Ganti Pasar", callback_data: "home" }]);

  return { inline_keyboard: rows };
}

function buildIndicatorPrompt(market, state) {
  const marketTitle = market === "us" ? "🇺🇸 Saham AS (US)" : "🇮🇩 Saham Indo (IDX)";
  const activeText =
    state.selected.length > 0
      ? state.selected.map((k) => INDICATOR_LABELS[k]).join(", ")
      : "(Belum ada yang dipilih)";

  return (
    `📊 <b>Screener ${marketTitle}</b>\n\n` +
    `Pilih indikator &amp; filter lalu tekan <b>Jalankan Scan Sekarang</b> (hasil muncul dalam beberapa detik dari cache harian):\n` +
    `• Indikator aktif: ${escapeHtml(activeText)}\n` +
    `• Mode gabungan: <b>${state.mode}</b>\n` +
    `• Min turun beruntun (MA Pullback): <b>${state.streak} hari</b>\n` +
    `• Filter TP (3–15%) &amp; R:R (≥1,5): <b>${state.filterOn ? "ON" : "OFF"}</b>\n` +
    `• Filter harga: <b>${escapeHtml(formatPriceFilterLabel(market, state.maxPrice))}</b>`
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

    // 1. Pesan teks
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
            "Ketik /start untuk menu scan & berita.\n" +
            "Atau langsung: /berita BBCA (Indo) atau /news AAPL (AS).",
        });
      }
      return new Response("OK");
    }

    // 2. Callback query (tombol inline)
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
        await sendNews(env, chatId, ticker, newsMarket === "us" ? "us" : "idx");
        return new Response("OK");
      }

      const parts = data.split(":");
      const action = parts[0];

      // Menu filter: m:<market>:<bits>:<mode>:<streak>:<maxPrice>:<flt>
      if (action === "m") {
        const market = parts[1] === "us" ? "us" : "idx";
        const state = decodeState(parts[2], parts[3], parts[4], parts[5], parts[6]);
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
            state.streak,
            state.maxPrice,
            state.flt
          ),
        });
        return new Response("OK");
      }

      // Hasil scan instan & pagination: p:<market>:<bits>:<mode>:<streak>:<maxPrice>:<flt>:<page>
      if (action === "p") {
        const market = parts[1] === "us" ? "us" : "idx";
        const state = decodeState(parts[2], parts[3], parts[4], parts[5], parts[6]);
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
          const snapshot = await fetchSnapshot(env, market);
          const view = buildScanResultView(snapshot, market, state, page);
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

      // Detail saham: d:<market>:<shortCode>:<bits>:<mode>:<streak>:<maxPrice>:<flt>:<backPage>
      if (action === "d") {
        const market = parts[1] === "us" ? "us" : "idx";
        const shortCode = parts[2];
        const state = decodeState(parts[3], parts[4], parts[5], parts[6], parts[7]);
        const backPage = Number(parts[8] || 0);

        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        try {
          const snapshot = await fetchSnapshot(env, market);
          const view = buildStockDetailView(snapshot, market, shortCode, state, backPage);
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
};
