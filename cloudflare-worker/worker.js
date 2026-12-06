// Cloudflare Worker untuk Bot Telegram Interaktif Screener Saham IDX & US
// Secrets yang wajib disetel di Cloudflare Worker Settings -> Variables and Secrets:
// - TELEGRAM_TOKEN   : Token bot dari @BotFather
// - ALLOWED_CHAT_ID  : Chat ID Telegram Anda (hanya Anda yang boleh memicu scan)
// - GITHUB_TOKEN     : Fine-grained PAT dengan izin Actions (Read and write) pada repo ini
// - GITHUB_REPO      : contoh "adamaja29/stock-screener-bot"

const INDICATOR_KEYS = ["ma_pullback", "rsi_oversold", "volume_spike"];
const INDICATOR_LABELS = {
  ma_pullback: "MA Pullback",
  rsi_oversold: "RSI Oversold (<35)",
  volume_spike: "Volume Spike (>1.5x)",
};

const PRICE_OPTIONS = ["0", "100", "500", "1000"];

function decodeState(mask, modeChar, streakStr, maxPriceStr) {
  const bits = (mask || "100").padEnd(3, "0").slice(0, 3);
  const selected = INDICATOR_KEYS.filter((_, idx) => bits[idx] === "1");
  const mode = modeChar === "O" ? "OR" : "AND";
  const streak = ["1", "2", "3"].includes(streakStr) ? streakStr : "1";
  const maxPrice = PRICE_OPTIONS.includes(String(maxPriceStr || "0"))
    ? String(maxPriceStr || "0")
    : "0";
  return { bits, selected, mode, streak, maxPrice };
}

function formatPriceFilterLabel(market, maxPrice) {
  if (maxPrice === "0") return "Semua harga";
  const curr = market === "us" ? "$" : "Rp ";
  const num = maxPrice === "1000" ? "1.000" : maxPrice;
  return `< ${curr}${num}`;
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

function buildHomeKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🇮🇩 Scan Saham Indo (IDX)", callback_data: "m:idx:100:A:1:0" },
        { text: "🇺🇸 Scan Saham AS (US)", callback_data: "m:us:100:A:1:0" },
      ],
      [{ text: "📰 Cek Berita Saham", callback_data: "news" }],
    ],
  };
}

const HOME_TEXT =
  "👋 *Screener Saham IDX & US*\n\n" +
  "Pilih pasar yang ingin di-scan, atau cek berita sebuah saham:";

// Penanda teks agar balasan kode saham bisa dikenali (bot tidak menyimpan state)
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

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
  Accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5",
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
};

const NEWS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Daftar sumber berita, dicoba berurutan. Kalau satu menolak/kosong, pindah ke berikutnya.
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
    // Bing membungkus link asli di parameter url=..., ambil link aslinya
    if (link.includes("bing.com")) {
      const wrapped = link.match(/[?&]url=([^&]+)/);
      if (wrapped) {
        try {
          link = decodeURIComponent(wrapped[1]);
        } catch {
          // biarkan link apa adanya
        }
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

  // Buang judul duplikat (berita sama dari banyak sumber)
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
  // Semua sumber gagal atau kosong
  if (errors.every((e) => e.endsWith(": kosong"))) return { items: [], sourceName: "-" };
  throw new Error(errors.join("; "));
}

// Dipakai endpoint diagnosa: GET /?debug=BBCA&market=idx
async function diagnoseNews(ticker, market) {
  const report = [];
  for (const source of newsSources(ticker, market)) {
    try {
      const items = await fetchFromSource(source);
      report.push({ source: source.name, ok: true, count: items.length, first: items[0]?.title || null });
    } catch (err) {
      report.push({ source: source.name, ok: false, error: String(err.message || err) });
    }
  }
  return report;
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

function buildIndicatorKeyboard(market, bits, modeChar, streak, maxPrice = "0") {
  const modeLabel = modeChar === "O" ? "OR" : "AND";
  const nextModeChar = modeChar === "O" ? "A" : "O";

  const rows = INDICATOR_KEYS.map((key, idx) => {
    const checked = bits[idx] === "1" ? "✅" : "⬜";
    const toggled = toggleBit(bits, idx);
    return [
      {
        text: `${checked} ${INDICATOR_LABELS[key]}`,
        callback_data: `m:${market}:${toggled}:${modeChar}:${streak}:${maxPrice}`,
      },
    ];
  });

  rows.push([
    {
      text: `🔀 Mode: ${modeLabel}`,
      callback_data: `m:${market}:${bits}:${nextModeChar}:${streak}:${maxPrice}`,
    },
    {
      text: `📉 Min Turun: ${streak} hari`,
      callback_data: `m:${market}:${bits}:${modeChar}:${nextStreak(streak)}:${maxPrice}`,
    },
  ]);

  const priceBtn = (val) => ({
    text: `${maxPrice === val ? "✅ " : ""}${formatPriceFilterLabel(market, val)}`,
    callback_data: `m:${market}:${bits}:${modeChar}:${streak}:${val}`,
  });

  rows.push([priceBtn("0"), priceBtn("100")]);
  rows.push([priceBtn("500"), priceBtn("1000")]);

  rows.push([
    {
      text: "🚀 Jalankan Scan Sekarang",
      callback_data: `run:${market}:${bits}:${modeChar}:${streak}:${maxPrice}`,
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
    `📊 *Screener ${marketTitle}*\n\n` +
    `Pilih indikator & batas harga lalu tekan *Jalankan Scan Sekarang*:\n` +
    `• Indikator aktif: ${activeText}\n` +
    `• Mode gabungan: *${state.mode}*\n` +
    `• Min turun beruntun (MA Pullback): *${state.streak} hari*\n` +
    `• Filter harga: *${formatPriceFilterLabel(market, state.maxPrice)}*`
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

async function triggerGithubWorkflow(env, market, state) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/screener_interactive.yml/dispatches`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "stock-screener-telegram-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: {
        market,
        indicators: state.selected.join(","),
        combine_mode: state.mode,
        min_down_streak: state.streak,
        max_price: state.maxPrice,
      },
    }),
  });
  return resp;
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

    // 1. Handle pesan teks (/start atau /menu)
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
          parse_mode: "Markdown",
          reply_markup: buildHomeKeyboard(),
        });
      } else if (lower.startsWith("/berita") || lower.startsWith("/news")) {
        // Format: /berita BBCA (Indo) atau /news AAPL (AS)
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
        // Ketik kode saham langsung -> tanya pasarnya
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

    // 2. Handle klik tombol inline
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
        // Kirim pesan baru (pesan berita memakai HTML, jadi lebih aman tidak di-edit)
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: HOME_TEXT,
          parse_mode: "Markdown",
          reply_markup: buildHomeKeyboard(),
        });
        return new Response("OK");
      }

      if (data === "news") {
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: "📰 *Cek Berita Saham*\n\nPilih pasar sahamnya dulu:",
          parse_mode: "Markdown",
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
      const market = parts[1] === "us" ? "us" : "idx";
      const state = decodeState(parts[2], parts[3], parts[4], parts[5]);

      if (action === "m") {
        await tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id });
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: buildIndicatorPrompt(market, state),
          parse_mode: "Markdown",
          reply_markup: buildIndicatorKeyboard(
            market,
            state.bits,
            state.mode === "OR" ? "O" : "A",
            state.streak,
            state.maxPrice
          ),
        });
        return new Response("OK");
      }

      if (action === "run") {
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
          text: "⏳ Memulai scan di GitHub Actions...",
        });

        const marketLabel = market === "us" ? "🇺🇸 US" : "🇮🇩 IDX";
        const indLabels = state.selected
          .map((k) => INDICATOR_LABELS[k] || k)
          .join(", ");
        const priceLabel = formatPriceFilterLabel(market, state.maxPrice);

        // Langsung hapus tombol & tampilkan status memproses agar user tahu bot sedang bekerja
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text:
            `⏳ <b>Memulai scan ${marketLabel}...</b>\n` +
            `• Indikator: ${escapeHtml(indLabels)}\n` +
            `• Mode: ${escapeHtml(state.mode)}\n` +
            `• Min turun: ${escapeHtml(state.streak)} hari\n` +
            `• Filter harga: ${escapeHtml(priceLabel)}`,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: [] },
        });

        const ghResp = await triggerGithubWorkflow(env, market, state);
        if (ghResp.status === 204 || ghResp.ok) {
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text:
              `⏳ <b>Sedang memindai ${marketLabel}...</b>\n` +
              `• Indikator: ${escapeHtml(indLabels)}\n` +
              `• Mode: ${escapeHtml(state.mode)}\n` +
              `• Min turun: ${escapeHtml(state.streak)} hari\n` +
              `• Filter harga: ${escapeHtml(priceLabel)}\n\n` +
              `Hasil lengkap akan masuk otomatis ke chat ini dalam ~45 detik.\n` +
              `Ketik /start kapan saja untuk scan lagi.`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [] },
          });
        } else {
          const errText = await ghResp.text();
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ Gagal memicu GitHub Actions (HTTP ${ghResp.status}).\nDetail: ${escapeHtml(errText.slice(0, 200))}`,
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: [] },
          });
        }
        return new Response("OK");
      }
    }

    return new Response("OK");
  },
};
