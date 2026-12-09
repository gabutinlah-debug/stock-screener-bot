"""Pembuat format laporan (format Indonesia + link TradingView) dan pengirim notifikasi Telegram."""

from datetime import datetime
import html
import os
from typing import Any

import requests

TELEGRAM_MAX_LENGTH = 4096

HARI_ID = ["Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu", "Minggu"]
BULAN_ID = [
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
]


def format_date_id(date_str: str) -> str:
    """Ubah '2026-12-04' menjadi 'Jumat, 4 Des 2026'."""
    try:
        dt = datetime.strptime(date_str[:10], "%Y-%m-%d")
        return f"{HARI_ID[dt.weekday()]}, {dt.day} {BULAN_ID[dt.month]} {dt.year}"
    except Exception:
        return date_str


def format_num_id(value: float, decimals: int = 0) -> str:
    """Format angka gaya Indonesia: pemisah ribuan '.' dan desimal ',' (misal 1.440 atau 13,8)."""
    formatted = f"{value:,.{decimals}f}"
    return formatted.replace(",", "_").replace(".", ",").replace("_", ".")


def format_price_id(price: float, currency: str) -> str:
    if currency == "Rp":
        return f"Rp {format_num_id(price, 0)}"
    return f"{currency}{format_num_id(price, 2)}"


def format_short_price(price: float, currency: str) -> str:
    if currency == "Rp":
        return format_num_id(price, 0)
    return f"{currency}{format_num_id(price, 2)}"


def tradingview_url(ticker: str, market_label: str) -> str:
    short = ticker[:-3] if ticker.endswith(".JK") else ticker
    if market_label.lower() == "idx" or ticker.endswith(".JK"):
        return f"https://stockbit.com/symbol/{short}"
    return f"https://www.tradingview.com/chart/?symbol={short}"


def split_message(text: str, max_length: int = 4000) -> list[str]:
    """Memecah pesan panjang menjadi beberapa bagian agar <= 4096 karakter."""
    if not text:
        return []
    limit = min(max_length, TELEGRAM_MAX_LENGTH)
    if len(text) <= limit:
        return [text]

    chunks: list[str] = []
    current_lines: list[str] = []
    current_len = 0

    for line in text.splitlines(keepends=True):
        if len(line) > limit:
            if current_lines:
                chunks.append("".join(current_lines).rstrip())
                current_lines = []
                current_len = 0
            for start in range(0, len(line), limit):
                chunks.append(line[start : start + limit].rstrip())
            continue

        if current_len + len(line) > limit and current_lines:
            chunks.append("".join(current_lines).rstrip())
            current_lines = [line]
            current_len = len(line)
        else:
            current_lines.append(line)
            current_len += len(line)

    if current_lines:
        chunks.append("".join(current_lines).rstrip())

    return [c for c in chunks if c]


def send_telegram_message(
    text: str,
    token: str | None = None,
    chat_id: str | None = None,
    parse_mode: str | None = "HTML",
    timeout: int = 20,
    reply_markup: dict[str, Any] | None = None,
) -> bool:
    """Mengirim pesan ke Telegram Bot API (otomatis memecah pesan panjang)."""
    bot_token = token or os.environ.get("TELEGRAM_TOKEN", "").strip()
    target_chat_id = chat_id or os.environ.get("TELEGRAM_CHAT_ID", "").strip()

    if not bot_token or not target_chat_id:
        raise RuntimeError(
            "TELEGRAM_TOKEN atau TELEGRAM_CHAT_ID belum disetel di environment/Secrets."
        )

    url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
    chunks = split_message(text, max_length=4000)
    total = len(chunks)

    for idx, chunk in enumerate(chunks, start=1):
        payload: dict[str, Any] = {
            "chat_id": target_chat_id,
            "text": chunk if total == 1 else f"[{idx}/{total}]\n{chunk}",
            "disable_web_page_preview": True,
        }
        if parse_mode:
            payload["parse_mode"] = parse_mode
        if reply_markup and idx == total:
            payload["reply_markup"] = reply_markup
        resp = requests.post(url, json=payload, timeout=timeout)
        if not resp.ok:
            raise RuntimeError(
                f"Gagal kirim Telegram (HTTP {resp.status_code}): {resp.text}"
            )
    return True


def edit_telegram_message(
    text: str,
    message_id: int,
    token: str | None = None,
    chat_id: str | None = None,
    parse_mode: str | None = "HTML",
    timeout: int = 20,
    reply_markup: dict[str, Any] | None = None,
) -> bool:
    """Mengubah pesan Telegram yang sudah ada secara langsung (in-place); fallback ke send_telegram_message jika gagal."""
    bot_token = token or os.environ.get("TELEGRAM_TOKEN", "").strip()
    target_chat_id = chat_id or os.environ.get("TELEGRAM_CHAT_ID", "").strip()

    if not bot_token or not target_chat_id:
        raise RuntimeError(
            "TELEGRAM_TOKEN atau TELEGRAM_CHAT_ID belum disetel di environment/Secrets."
        )

    safe_text = text if len(text) <= TELEGRAM_MAX_LENGTH else text[: TELEGRAM_MAX_LENGTH - 20] + "\n..."
    url = f"https://api.telegram.org/bot{bot_token}/editMessageText"
    payload: dict[str, Any] = {
        "chat_id": target_chat_id,
        "message_id": int(message_id),
        "text": safe_text,
        "disable_web_page_preview": True,
    }
    if parse_mode:
        payload["parse_mode"] = parse_mode
    if reply_markup:
        payload["reply_markup"] = reply_markup

    try:
        resp = requests.post(url, json=payload, timeout=timeout)
        body = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else {}
        if resp.ok and body.get("ok", True):
            return True
        print(f"[Telegram edit fallback] HTTP {resp.status_code}: {resp.text[:200]}")
    except Exception as exc:
        print(f"[Telegram edit fallback] {exc}")

    return send_telegram_message(
        text,
        token=token,
        chat_id=chat_id,
        parse_mode=parse_mode,
        timeout=timeout,
        reply_markup=reply_markup,
    )


def format_screener_report(
    market_label: str,
    run_date: str,
    currency: str,
    enabled_indicators: list[str],
    combine_mode: str,
    new_buys: list[dict[str, Any]],
    exits: list[dict[str, Any]],
    active_positions: list[dict[str, Any]],
    failed_tickers: list[str],
    scanned_count: int,
    liquid_count: int,
    min_price: float = 0.0,
    max_price: float = 0.0,
    many_signals_threshold: int = 15,
    top_limit: int = 10,
) -> str:
    """Menyusun laporan Telegram ringkas gaya Indonesia (HTML + link TradingView)."""
    if min_price > 0 and max_price > 0:
        price_label = f"{format_price_id(min_price, currency)}–{format_short_price(max_price, currency)}"
    elif max_price > 0:
        price_label = f"{format_price_id(0, currency)}–{format_short_price(max_price, currency)}"
    elif min_price > 0:
        price_label = f"&gt; {format_price_id(min_price, currency)}"
    else:
        price_label = "Semua harga"
    ind_text = html.escape(", ".join(enabled_indicators) if enabled_indicators else "-")
    date_header = format_date_id(run_date)

    lines: list[str] = [
        f"📊 <b>SCREENER {market_label.upper()}</b> — Data penutupan <b>{date_header}</b>",
        f"Indikator ({html.escape(combine_mode)}): {ind_text} | Harga: {price_label}",
        f"Dipindai: {scanned_count} | Lolos likuiditas: {liquid_count}",
        "",
    ]

    if len(new_buys) > many_signals_threshold:
        lines.append(
            f"⚠️ <b>Peringatan:</b> banyak sinyal serentak ({len(new_buys)} saham), pasar mungkin sedang turun."
        )
        lines.append("")

    if not new_buys and not exits:
        lines.append("ℹ️ Tidak ada sinyal hari ini (tidak ada sinyal BELI baru maupun alert JUAL).")
        lines.append("")

    if new_buys:
        shown = new_buys[:top_limit]
        lines.append(
            f"🟢 <b>SINYAL BELI BARU ({len(new_buys)} saham, urutan skor tertinggi)</b>"
        )
        for item in shown:
            ticker = item["ticker"]
            short = ticker[:-3] if ticker.endswith(".JK") else ticker
            tv_link = tradingview_url(ticker, market_label)
            close_str = format_price_id(float(item["harga_sinyal"]), currency)
            tp_str = format_short_price(float(item["tp_price"]), currency)
            sl_str = format_short_price(float(item["sl_price"]), currency)
            tp_val = float(item.get("tp_pct", 0.0))
            tp_sign = "+" if tp_val >= 0 else ""
            tp_pct = format_num_id(tp_val, 1)
            down_s = int(item.get("streak_saat_sinyal", 0))
            up_s = int(item.get("up_streak", 0))
            if down_s > 0:
                streak_text = f"turun {down_s} hari"
            elif up_s > 0:
                streak_text = f"naik {up_s} hari"
            else:
                streak_text = "tetap"
            gap_tag = " ⚠️data bolong" if item.get("has_gap") else ""

            lines.append(
                f"• <a href=\"{tv_link}\"><b>{html.escape(short)}</b></a> | "
                f"{close_str} | {streak_text} | "
                f"SMA21 {tp_str} ({tp_sign}{tp_pct}%) | SL -7% {sl_str}{gap_tag}"
            )

        if len(new_buys) > top_limit:
            lines.append(
                f"<i>...dan {len(new_buys) - top_limit} saham lainnya. Ketik /start untuk lihat halaman berikutnya &amp; Detail per saham.</i>"
            )
        lines.append(
            "<i>Aturan jual: kembali ke SMA21, maks 10 hari, atau SL -7%. Harga acuan = Close hari sinyal, eksekusi nyata umumnya di Open hari berikutnya.</i>"
        )
        lines.append("")

    if exits:
        lines.append(f"🔴 <b>ALERT JUAL / EXIT ({len(exits)})</b>")
        for item in exits:
            ticker = item["ticker"]
            short = ticker[:-3] if ticker.endswith(".JK") else ticker
            tv_link = tradingview_url(ticker, market_label)
            close_str = format_price_id(float(item["exit_close"]), currency)
            entry_str = format_price_id(float(item["harga_sinyal"]), currency)
            ret_val = float(item["return_pct"])
            ret_sign = "+" if ret_val >= 0 else ""
            ret_str = f"{ret_sign}{format_num_id(ret_val, 1)}%"
            code = html.escape(str(item.get("exit_code") or "Exit"))
            lines.append(
                f"• <a href=\"{tv_link}\"><b>{html.escape(short)}</b></a> | "
                f"{close_str} (dari {entry_str}) | {ret_str} | Hari ke-{item['hari_berjalan']} | <b>{code}</b>"
            )
        lines.append("")

    if active_positions:
        lines.append(f"📌 <b>POSISI AKTIF ({len(active_positions)})</b>")
        for pos in active_positions[:15]:
            ticker = pos["ticker"]
            short = ticker[:-3] if ticker.endswith(".JK") else ticker
            curr_str = format_price_id(float(pos["current_close"]), currency)
            pnl_val = float(pos["floating_pnl_pct"])
            pnl_sign = "+" if pnl_val >= 0 else ""
            pnl_str = f"{pnl_sign}{format_num_id(pnl_val, 1)}%"
            lines.append(
                f"• <b>{html.escape(short)}</b> | Hari ke-{pos['hari_berjalan']} | "
                f"Kini {curr_str} ({pnl_str})"
            )
        if len(active_positions) > 15:
            lines.append(f"<i>...dan {len(active_positions) - 15} posisi aktif lainnya.</i>")
        lines.append("")
    else:
        lines.append("📌 <b>POSISI AKTIF:</b> Tidak ada.")
        lines.append("")

    if failed_tickers:
        preview = ", ".join(failed_tickers[:10])
        more = f" (+{len(failed_tickers) - 10} lainnya)" if len(failed_tickers) > 10 else ""
        lines.append(
            f"⚠️ Gagal unduh ({len(failed_tickers)}): {html.escape(preview)}{more}"
        )
        lines.append("")

    lines.append("<i>Bukan saran investasi.</i>")
    return "\n".join(lines).strip()
