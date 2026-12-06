"""Pembuat format laporan dan pengirim notifikasi ke Telegram."""

import os
from typing import Any

import requests

TELEGRAM_MAX_LENGTH = 4096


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
    timeout: int = 20,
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
        payload = {
            "chat_id": target_chat_id,
            "text": chunk if total == 1 else f"[{idx}/{total}]\n{chunk}",
            "disable_web_page_preview": True,
        }
        resp = requests.post(url, json=payload, timeout=timeout)
        if not resp.ok:
            raise RuntimeError(
                f"Gagal kirim Telegram (HTTP {resp.status_code}): {resp.text}"
            )
    return True


def _format_price(price: float, currency: str) -> str:
    if currency == "Rp":
        return f"Rp {price:,.0f}"
    return f"{currency}{price:,.2f}"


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
    max_price: float = 0.0,
) -> str:
    """Menyusun satu ringkasan pesan Telegram untuk satu kali run pasar."""
    price_label = (
        f"< {_format_price(max_price, currency)}" if max_price > 0 else "Semua harga"
    )
    lines: list[str] = [
        f"📊 SCREENER SAHAM {market_label.upper()} ({run_date})",
        f"Indikator aktif ({combine_mode}): {', '.join(enabled_indicators) if enabled_indicators else '-'}",
        f"Filter harga: {price_label} | Dipindai: {scanned_count} saham | Lolos likuiditas: {liquid_count}",
        "",
    ]

    if not new_buys and not exits:
        lines.append("ℹ️ Tidak ada sinyal hari ini (tidak ada sinyal BELI baru maupun alert JUAL).")
        lines.append("")

    if new_buys:
        lines.append(f"🟢 SINYAL BELI BARU ({len(new_buys)})")
        for item in new_buys:
            ma_info = item.get("ma_detail") or {}
            ma_count = ma_info.get("ma_above_count")
            ma_total = ma_info.get("ma_total", 4)
            ma_text = (
                f"Di bawah {ma_count}/{ma_total} MA" if ma_count is not None else "-"
            )
            streak = item.get("streak_saat_sinyal", 0)
            dist_sma21 = ma_info.get("dist_sma21_pct")
            dist_text = f"{dist_sma21:+.2f}%" if dist_sma21 is not None else "-"
            close_str = _format_price(float(item["harga_sinyal"]), currency)
            pemicu = ", ".join(item.get("indikator_pemicu", []))

            lines.append(
                f"• {item['ticker']} | Close: {close_str} | {ma_text} | "
                f"Turun: {streak} hari | Jarak SMA21: {dist_text} | [{pemicu}]"
            )

            ma_vals = ma_info.get("ma_values") or {}
            avg_parts: list[str] = []
            for period, label in ((5, "1mgg"), (21, "1bln"), (63, "3bln"), (252, "1thn")):
                val = ma_vals.get(period)
                if val is not None:
                    avg_parts.append(f"{label} {_format_price(float(val), currency)}")
            if avg_parts:
                lines.append(f"  Rata²: {' | '.join(avg_parts)}")
        lines.append(
            "Catatan: harga_sinyal memakai Close hari sinyal (SL/P&L mengacu ke harga ini), "
            "namun eksekusi beli nyata umumnya terjadi di harga Open hari bursa berikutnya."
        )
        lines.append("")

    if exits:
        lines.append(f"🔴 ALERT JUAL / EXIT ({len(exits)})")
        for item in exits:
            close_str = _format_price(float(item["exit_close"]), currency)
            entry_str = _format_price(float(item["harga_sinyal"]), currency)
            ret_pct = float(item["return_pct"])
            alasan = " + ".join(item.get("reasons", []))
            lines.append(
                f"• {item['ticker']} | Close: {close_str} (dari {entry_str}) | "
                f"Hasil: {ret_pct:+.2f}% | Hari ke-{item['hari_berjalan']} | "
                f"Alasan: {alasan}"
            )
        lines.append("")

    if active_positions:
        lines.append(f"📌 POSISI AKTIF ({len(active_positions)})")
        for pos in active_positions:
            entry_str = _format_price(float(pos["harga_sinyal"]), currency)
            curr_str = _format_price(float(pos["current_close"]), currency)
            pnl_pct = float(pos["floating_pnl_pct"])
            lines.append(
                f"• {pos['ticker']} | Hari ke-{pos['hari_berjalan']} | "
                f"Sinyal: {entry_str} -> Kini: {curr_str} | "
                f"Floating P/L: {pnl_pct:+.2f}% (sejak {pos['tanggal_sinyal']})"
            )
        lines.append("")
    else:
        lines.append("📌 POSISI AKTIF: Tidak ada.")
        lines.append("")

    if failed_tickers:
        lines.append(
            f"⚠️ Gagal/Timeout unduh data ({len(failed_tickers)}): {', '.join(failed_tickers)}"
        )
        lines.append("")

    lines.append("Bukan saran investasi.")
    return "\n".join(lines).strip()
