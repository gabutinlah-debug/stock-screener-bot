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

function decodeState(mask, modeChar, streakStr) {
  const bits = (mask || "100").padEnd(3, "0").slice(0, 3);
  const selected = INDICATOR_KEYS.filter((_, idx) => bits[idx] === "1");
  const mode = modeChar === "O" ? "OR" : "AND";
  const streak = ["1", "2", "3"].includes(streakStr) ? streakStr : "1";
  return { bits, selected, mode, streak };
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
        { text: "🇮🇩 Saham Indo (IDX)", callback_data: "m:idx:100:A:1" },
        { text: "🇺🇸 Saham AS (US)", callback_data: "m:us:100:A:1" },
      ],
    ],
  };
}

function buildIndicatorKeyboard(market, bits, modeChar, streak) {
  const modeLabel = modeChar === "O" ? "OR" : "AND";
  const nextModeChar = modeChar === "O" ? "A" : "O";

  const rows = INDICATOR_KEYS.map((key, idx) => {
    const checked = bits[idx] === "1" ? "✅" : "⬜";
    const toggled = toggleBit(bits, idx);
    return [
      {
        text: `${checked} ${INDICATOR_LABELS[key]}`,
        callback_data: `m:${market}:${toggled}:${modeChar}:${streak}`,
      },
    ];
  });

  rows.push([
    {
      text: `🔀 Mode: ${modeLabel}`,
      callback_data: `m:${market}:${bits}:${nextModeChar}:${streak}`,
    },
    {
      text: `📉 Min Turun: ${streak} hari`,
      callback_data: `m:${market}:${bits}:${modeChar}:${nextStreak(streak)}`,
    },
  ]);

  rows.push([
    {
      text: "🚀 Jalankan Scan Sekarang",
      callback_data: `run:${market}:${bits}:${modeChar}:${streak}`,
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
    `Pilih indikator yang ingin dipakai lalu tekan *Jalankan Scan Sekarang*:\n` +
    `• Indikator aktif: ${activeText}\n` +
    `• Mode gabungan: *${state.mode}*\n` +
    `• Min turun beruntun (MA Pullback): *${state.streak} hari*`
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
      if (text.startsWith("/start") || text.startsWith("/menu") || text.startsWith("/scan")) {
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: "👋 *Screener Saham IDX & US*\n\nPilih pasar yang ingin Anda scan:",
          parse_mode: "Markdown",
          reply_markup: buildHomeKeyboard(),
        });
      } else {
        await tgApi(env, "sendMessage", {
          chat_id: chatId,
          text: "Ketik /start untuk memilih pasar (IDX / US) dan indikator.",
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
        await tgApi(env, "editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: "👋 *Screener Saham IDX & US*\n\nPilih pasar yang ingin Anda scan:",
          parse_mode: "Markdown",
          reply_markup: buildHomeKeyboard(),
        });
        return new Response("OK");
      }

      const parts = data.split(":");
      const action = parts[0];
      const market = parts[1] === "us" ? "us" : "idx";
      const state = decodeState(parts[2], parts[3], parts[4]);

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
            state.streak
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

        const ghResp = await triggerGithubWorkflow(env, market, state);
        if (ghResp.status === 204 || ghResp.ok) {
          const marketLabel = market === "us" ? "🇺🇸 US" : "🇮🇩 IDX";
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text:
              `⏳ *Sedang memindai ${marketLabel}...*\n` +
              `• Indikator: ${state.selected.join(", ")}\n` +
              `• Mode: ${state.mode}\n` +
              `• Min turun: ${state.streak} hari\n\n` +
              `Hasil lengkap akan masuk otomatis ke chat ini dalam ~45 detik.\n` +
              `Ketik /start kapan saja untuk scan lagi.`,
            parse_mode: "Markdown",
          });
        } else {
          const errText = await ghResp.text();
          await tgApi(env, "editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text: `❌ Gagal memicu GitHub Actions (HTTP ${ghResp.status}).\nDetail: ${errText.slice(0, 200)}`,
          });
        }
        return new Response("OK");
      }
    }

    return new Response("OK");
  },
};
