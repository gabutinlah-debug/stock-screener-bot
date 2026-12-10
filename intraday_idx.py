"""Mesin Screener Intraday Live, Open = Low, Awal Sesi, BSJP Sore, & Watchlist Pagi IDX."""

from __future__ import annotations

import argparse
import base64
from collections import Counter
from datetime import datetime, timedelta, timezone
import html
import json
import os
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pandas as pd
import requests
import yfinance as yf

from notifier import (
    edit_telegram_message,
    format_date_id,
    format_num_id,
    format_price_id,
    send_telegram_message,
    tradingview_url,
)

WIB_TZ = ZoneInfo("Asia/Jakarta")
WIB_FALLBACK = timezone(timedelta(hours=7))


def _now_wib() -> datetime:
    try:
        return datetime.now(WIB_TZ)
    except Exception:
        return datetime.now(WIB_FALLBACK)


def _to_wib(ts: Any) -> datetime | None:
    try:
        p_ts = pd.Timestamp(ts)
        if pd.isna(p_ts):
            return None
        if p_ts.tzinfo is None:
            dt = p_ts.to_pydatetime().replace(tzinfo=timezone.utc)
        else:
            dt = p_ts.to_pydatetime()
        return dt.astimezone(WIB_TZ)
    except Exception:
        return None


def _is_open_low(open_p: float | None, low_p: float | None, close_p: float | None) -> bool:
    if open_p is None or low_p is None or close_p is None:
        return False
    if open_p <= 0 or low_p <= 0:
        return False
    return abs(open_p - low_p) <= max(1e-6, open_p * 0.0005) and close_p >= open_p


def _load_snapshot_stocks(
    snapshot_path: str, liquid_only: bool = False
) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, dict[str, Any]]]:
    path = Path(snapshot_path)
    if not path.exists():
        raise FileNotFoundError(f"Snapshot IDX tidak ditemukan: {snapshot_path}")
    snapshot = json.loads(path.read_text(encoding="utf-8"))
    stocks = snapshot.get("stocks") or []
    selected = [s for s in stocks if s.get("liq") is True] if liquid_only else list(stocks)
    snap_by_ticker = {str(s["t"]): s for s in selected if s.get("t")}
    return snapshot, selected, snap_by_ticker


BSJP_VAL_MIN = {
    "0": (0, "Semua"),
    "1": (500_000_000, "≥ Rp 500 Jt"),
    "2": (1_000_000_000, "≥ Rp 1 M"),
    "3": (10_000_000_000, "≥ Rp 10 M"),
}

BSJP_PRICE_LABELS = {
    "0": "Semua",
    "1": "Rp 0–100",
    "2": "Rp 100–500",
    "3": "Rp 500–1.000",
}


def parse_bsjp_opts(raw: str = "11110:1:0") -> dict[str, Any]:
    """Parse string opsi BSJP '<5bits>:<valCode>:<priceCode>'."""
    parts = [p.strip() for p in str(raw or "11110:1:0").split(":")]
    raw_bits = parts[0] if len(parts) > 0 and parts[0] else "11110"
    bits = "".join(ch if ch in ("0", "1") else "1" for ch in raw_bits).ljust(5, "0")[:5]
    val_code = parts[1] if len(parts) > 1 and parts[1] in BSJP_VAL_MIN else "1"
    price_code = parts[2] if len(parts) > 2 and parts[2] in BSJP_PRICE_LABELS else "0"
    min_val, val_label = BSJP_VAL_MIN[val_code]
    return {
        "raw": f"{bits}:{val_code}:{price_code}",
        "bits": bits,
        "vol_req": bits[0] == "1",
        "no_fca": bits[1] == "1",
        "fresh_move": bits[2] == "1",
        "near_high_ma": bits[3] == "1",
        "req_ol": bits[4] == "1",
        "val_code": val_code,
        "min_val": min_val,
        "val_label": val_label,
        "price_code": price_code,
        "price_label": BSJP_PRICE_LABELS[price_code],
    }


def _matches_price_range(price: float, price_code: str) -> bool:
    if price_code == "1":
        return 0 < price <= 100.0
    if price_code == "2":
        return 100.0 < price <= 500.0
    if price_code == "3":
        return 500.0 < price <= 1000.0
    return True


def _format_bsjp_summary(opts: dict[str, Any]) -> str:
    parts: list[str] = []
    if opts["vol_req"]:
        parts.append("Vol ≥1,3x")
    parts.append(f"Transaksi {opts['val_label']}")
    if opts["no_fca"]:
        parts.append("≥Rp 51")
    if opts["fresh_move"]:
        parts.append("+1–10%/Fresh")
    if opts["near_high_ma"]:
        parts.append("Dekat High/MA")
    if opts["req_ol"]:
        parts.append("Open=Low")
    parts.append(f"Harga: {opts['price_label']}")
    return " • ".join(parts)


def _build_detail_keyboard(
    items: list[dict[str, Any]],
    mode: str = "watchlist",
    bsjp_opts_str: str = "11110:1:0",
) -> dict[str, Any]:
    rows: list[list[dict[str, str]]] = []
    cb_suffix = "wl:0:0:0" if mode == "watchlist" else f"lv:{mode}"
    codes = [str(it["s"]) for it in items[:10]]
    for i in range(0, len(codes), 5):
        rows.append(
            [
                {"text": f"🔍 {code}", "callback_data": f"d:idx:{code}:{cb_suffix}"}
                for code in codes[i : i + 5]
            ]
        )
    if mode == "bsjp":
        rows.append(
            [{"text": "⚙️ Ubah Filter BSJP", "callback_data": f"bsjp:{bsjp_opts_str}"}]
        )
    rows.append(
        [
            {"text": "⚡ Menu Live & BSJP", "callback_data": "live:idx"},
            {"text": "🏠 Menu Utama", "callback_data": "home"},
        ]
    )
    return {"inline_keyboard": rows}


def _save_live_result_to_github(
    mode: str, text: str, reply_markup: dict[str, Any]
) -> None:
    """Simpan hasil scan live ke branch terpisah 'live-cache' agar tombol Kembali memulihkan daftarnya."""
    if mode not in ("bsjp", "opening", "open_low"):
        return
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    if not token or not repo:
        return

    api_url = f"https://api.github.com/repos/{repo}/contents/live_{mode}.json"
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "stock-screener-intraday-idx",
    }
    try:
        sha = None
        get_resp = requests.get(f"{api_url}?ref=live-cache", headers=headers, timeout=15)
        if get_resp.status_code == 200:
            sha = get_resp.json().get("sha")

        payload_obj = {
            "mode": mode,
            "updated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "text": text,
            "reply_markup": reply_markup,
        }
        encoded = base64.b64encode(
            json.dumps(payload_obj, ensure_ascii=False).encode("utf-8")
        ).decode("ascii")

        put_body: dict[str, Any] = {
            "message": f"chore(live-cache): update live_{mode}.json",
            "content": encoded,
            "branch": "live-cache",
        }
        if sha:
            put_body["sha"] = sha

        put_resp = requests.put(api_url, headers=headers, json=put_body, timeout=20)
        if not put_resp.ok:
            print(
                f"[live-cache warn] Gagal simpan live_{mode}.json (HTTP {put_resp.status_code}): "
                f"{put_resp.text[:160]}"
            )
    except Exception as exc:
        print(f"[live-cache warn] {exc}")


def _extract_ticker_df(raw: pd.DataFrame | None, ticker: str, single_mode: bool) -> pd.DataFrame | None:
    if raw is None or raw.empty:
        return None
    if isinstance(raw.columns, pd.MultiIndex):
        lvl0 = raw.columns.get_level_values(0)
        if ticker in lvl0:
            sub = raw[ticker]
        elif len(lvl0) > 0 and single_mode:
            sub = raw.xs(lvl0[0], axis=1, level=0)
        else:
            return None
    else:
        sub = raw
    if sub is None or sub.empty or "Close" not in sub.columns:
        return None
    clean = sub.copy()
    idx = pd.DatetimeIndex(clean.index)
    if idx.tz is not None:
        idx = idx.tz_localize(None)
    clean.index = idx.normalize()
    clean = clean[~clean.index.duplicated(keep="last")]
    clean = clean.dropna(subset=["Close"]).sort_index()
    return None if clean.empty else clean


def _fetch_live_clock_wib() -> tuple[str | None, str | None]:
    """Ambil timestamp bar 5 menit terbaru (HH:MM WIB dan YYYY-MM-DD) dari saham acuan IDX."""
    latest_dt: datetime | None = None
    for probe in ("BBCA.JK", "BBRI.JK"):
        try:
            df_5m = yf.Ticker(probe).history(
                period="1d", interval="5m", auto_adjust=False, timeout=15
            )
            if df_5m is None or df_5m.empty:
                continue
            dt_wib = _to_wib(df_5m.index[-1])
            if dt_wib is not None and (latest_dt is None or dt_wib > latest_dt):
                latest_dt = dt_wib
        except Exception:
            continue
    if latest_dt is None:
        return None, None
    return latest_dt.strftime("%H:%M WIB"), latest_dt.strftime("%Y-%m-%d")


def _download_intraday_daily(tickers: list[str], chunk_size: int = 100) -> dict[str, pd.DataFrame]:
    """Mengunduh bar harian 5 hari terakhir (termasuk bar intraday berjalan) tanpa auto_adjust."""
    result: dict[str, pd.DataFrame] = {}
    for start in range(0, len(tickers), chunk_size):
        chunk = tickers[start : start + chunk_size]
        if not chunk:
            continue
        try:
            raw = yf.download(
                tickers=chunk,
                period="5d",
                interval="1d",
                auto_adjust=False,
                group_by="ticker",
                threads=True,
                progress=False,
                timeout=25,
            )
            single = len(chunk) == 1
            for t in chunk:
                sub = _extract_ticker_df(raw, t, single)
                if sub is not None:
                    result[t] = sub
        except Exception:
            continue
    return result


def evaluate_watchlist(stocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Menyaring kandidat Watchlist Pantau Pagi dari data penutupan terakhir di snapshot."""
    passed: list[dict[str, Any]] = []
    for s in stocks:
        try:
            c = float(s.get("c") or 0)
            o = float(s.get("o") or 0)
            h = float(s.get("h") or 0)
            m5 = float(s.get("m5") or 0)
            m20 = float(s.get("m20") or 0)
            m200 = float(s.get("m200") or 0)
            hi20 = float(s.get("hi20") or 0)
            ch = float(s.get("ch") or 0)
            vr_raw = s.get("vr")
            vr = float(vr_raw) if vr_raw is not None else 0.0
            is_ol = bool(s.get("ol"))

            if c <= 0 or o <= 0 or h <= 0 or c < o:
                continue
            if ch < 1.5 or ch > 20.0:
                continue
            from_high_pct = ((h - c) / h) * 100.0
            if from_high_pct > 2.5:
                continue
            if not (m5 > 0 and c > m5 and m20 > 0 and c > m20):
                continue

            is_bo20 = hi20 > 0 and c >= hi20
            if not (vr >= 1.3 or is_ol or is_bo20):
                continue

            score = (
                (30.0 if is_ol else 0.0)
                + (20.0 if is_bo20 else 0.0)
                + min(vr, 4.0) * 10.0
                + max(0.0, 2.5 - from_high_pct) * 6.0
                + (10.0 if (m200 > 0 and c > m200) else 0.0)
            )
            passed.append(
                {
                    **s,
                    "from_high_pct": round(from_high_pct, 2),
                    "is_ol": is_ol,
                    "is_bo20": is_bo20,
                    "vr_val": vr,
                    "score": round(score, 2),
                }
            )
        except Exception:
            continue
    passed.sort(key=lambda x: x["score"], reverse=True)
    return passed


def format_watchlist_message(
    snapshot: dict[str, Any],
    items: list[dict[str, Any]],
    scanned_count: int,
    liquid_only: bool = False,
) -> str:
    as_of = str(snapshot.get("as_of_date") or "")
    top = items[:10]
    scope_desc = (
        f"Saham likuid ({scanned_count})"
        if liquid_only
        else f"Semua saham IDX ({scanned_count} dipindai)"
    )
    lines = [
        "📋 <b>WATCHLIST PANTAU PAGI IDX</b>",
        f"📅 Basis data penutupan: <b>{html.escape(format_date_id(as_of))}</b>",
        f"<i>{scope_desc} tutup kuat dekat High + momentum/volume untuk dipantau 09:00–09:25 WIB.</i>",
        "",
    ]
    if not top:
        scope_noun = "saham likuid" if liquid_only else "saham IDX"
        lines.append(f"ℹ️ Tidak ada {scope_noun} yang memenuhi kriteria watchlist pantau pagi hari ini.")
        lines.append("💡 Gunakan <b>⚡ Scan Live Awal Sesi</b> setelah jam 09:20 WIB untuk pantau lonjakan pagi.")
    else:
        lines.append(f"🟢 <b>LOLOS: {len(items)} saham</b> (tampilkan {len(top)} skor tertinggi)")
        for idx, it in enumerate(top, start=1):
            code = str(it["s"])
            link = tradingview_url(str(it["t"]), "idx")
            price_str = format_price_id(float(it["c"]), "Rp")
            ch_str = format_num_id(float(it["ch"]), 1)
            vr_str = f"{format_num_id(float(it['vr_val']), 1)}x" if it["vr_val"] > 0 else "-"
            liq_tag = "" if it.get("liq") else " 🔸"
            badges = []
            if it["is_ol"]:
                badges.append("🟢 Open=Low")
            if it["is_bo20"]:
                badges.append("🔥 Breakout 20h")
            badges.append(
                "Di High" if it["from_high_pct"] <= 0.05 else f"Dekat High (-{format_num_id(it['from_high_pct'], 1)}%)"
            )
            lines.append(
                f"{idx}. <a href=\"{link}\"><b>{html.escape(code)}</b></a> | {price_str} (+{ch_str}%){liq_tag}\n"
                f"   Vol: {vr_str} • {' | '.join(badges)}"
            )
        lines.append("")
        if not liquid_only:
            lines.append("<i>🔸 = transaksi harian di bawah batas likuiditas tinggi (hati-hati bid/offer tipis).</i>")
        lines.append("<i>Cek bid/offer real-time di Stockbit jam 08:50–09:25 WIB sebelum masuk/jual BSJP.</i>")
    lines.append("<i>Bukan saran investasi.</i>")
    return "\n".join(lines)


def _collect_live_metrics(
    tickers: list[str],
    snap_by_ticker: dict[str, dict[str, Any]],
) -> tuple[str, list[dict[str, Any]], int]:
    """Unduh bar harian 5d terbaru dan hitung metrik intraday untuk seluruh saham IDX terpilih."""
    raw_map = _download_intraday_daily(tickers, chunk_size=100)
    if not raw_map:
        raise RuntimeError("Gagal mengunduh data intraday dari Yahoo Finance.")

    date_counter: Counter[str] = Counter()
    for df in raw_map.values():
        if not df.empty:
            date_counter[pd.Timestamp(df.index[-1]).strftime("%Y-%m-%d")] += 1

    if not date_counter:
        raise RuntimeError("Tidak ada tanggal perdagangan valid dari data intraday.")

    latest_bar_date = date_counter.most_common(1)[0][0]
    metrics: list[dict[str, Any]] = []

    for ticker, df in raw_map.items():
        try:
            if df.empty:
                continue
            bar_date = pd.Timestamp(df.index[-1]).strftime("%Y-%m-%d")
            if bar_date != latest_bar_date:
                continue

            row = df.iloc[-1]
            open_p = float(row["Open"]) if "Open" in row and not pd.isna(row["Open"]) else 0.0
            high_p = float(row["High"]) if "High" in row and not pd.isna(row["High"]) else 0.0
            low_p = float(row["Low"]) if "Low" in row and not pd.isna(row["Low"]) else 0.0
            price = float(row["Close"])
            vol = float(row["Volume"]) if "Volume" in row and not pd.isna(row["Volume"]) else 0.0

            if price <= 0 or vol <= 0:
                continue

            snap = snap_by_ticker.get(ticker) or {}
            prev_close = float(df["Close"].iloc[-2]) if len(df) >= 2 else float(snap.get("c") or price)
            if prev_close <= 0:
                continue

            chg_pct = ((price - prev_close) / prev_close) * 100.0
            gap_pct = ((open_p - prev_close) / prev_close) * 100.0 if open_p > 0 else 0.0
            from_high_pct = ((high_p - price) / high_p) * 100.0 if high_p > 0 else 99.0
            is_ol = _is_open_low(open_p, low_p, price)
            intraday_val = price * vol

            v20 = float(snap.get("v20") or 0.0)
            m5 = float(snap.get("m5") or 0.0)
            m20 = float(snap.get("m20") or 0.0)
            m200 = float(snap.get("m200") or 0.0)
            hi20 = float(snap.get("hi20") or 0.0)
            rsi_val = float(snap["rsi"]) if snap.get("rsi") is not None else None
            dip_val = float(snap["dip"]) if snap.get("dip") is not None else None
            dim_val = float(snap["dim"]) if snap.get("dim") is not None else None
            snap_date = str(snap.get("d") or "")
            snap_us = int(snap.get("us") or 0)

            if chg_pct <= 0:
                effective_up_streak = 0
            elif snap_date and snap_date < bar_date:
                effective_up_streak = snap_us + 1
            else:
                effective_up_streak = max(1, snap_us)

            is_dip_gt_dim = bool(dip_val is not None and dim_val is not None and dip_val > dim_val)

            vol_ratio = (vol / v20) if v20 > 0 else 0.0
            vol_pct_daily = vol_ratio * 100.0
            is_bo20 = hi20 > 0 and price >= hi20

            metrics.append(
                {
                    "t": ticker,
                    "s": str(snap.get("s") or ticker.replace(".JK", "")),
                    "d": bar_date,
                    "o": open_p,
                    "h": high_p,
                    "l": low_p,
                    "c": price,
                    "v": int(round(vol)),
                    "chg_pct": chg_pct,
                    "gap_pct": gap_pct,
                    "from_high_pct": from_high_pct,
                    "is_ol": is_ol,
                    "intraday_val": intraday_val,
                    "m5": m5,
                    "m20": m20,
                    "m200": m200,
                    "hi20": hi20,
                    "rsi": rsi_val,
                    "effective_up_streak": effective_up_streak,
                    "is_dip_gt_dim": is_dip_gt_dim,
                    "vol_ratio": vol_ratio,
                    "vol_pct_daily": vol_pct_daily,
                    "is_bo20": is_bo20,
                    "liq": bool(snap.get("liq")),
                }
            )
        except Exception:
            continue

    return latest_bar_date, metrics, len(raw_map)


def evaluate_live_mode(
    mode: str,
    metrics: list[dict[str, Any]],
    bsjp_opts: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    opts = bsjp_opts or parse_bsjp_opts()
    passed: list[dict[str, Any]] = []
    for m in metrics:
        price = m["c"]
        open_p = m["o"]
        chg_pct = m["chg_pct"]
        from_high_pct = m["from_high_pct"]
        is_ol = m["is_ol"]
        val = m["intraday_val"]
        vol_ratio = m["vol_ratio"]
        vol_pct = m["vol_pct_daily"]
        is_bo20 = m["is_bo20"]
        m5 = m["m5"]
        m20 = m["m20"]
        m200 = m["m200"]

        if mode == "opening":
            if m["v"] <= 0:
                continue
            if not (1.5 <= chg_pct <= 18.0):
                continue
            if open_p <= 0 or price < open_p or from_high_pct > 2.5:
                continue
            if not (is_ol or vol_pct >= 20.0 or is_bo20):
                continue
            score = (
                (35.0 if is_ol else 0.0)
                + min(vol_pct, 150.0) * 0.35
                + (15.0 if is_bo20 else 0.0)
                + max(0.0, 2.5 - from_high_pct) * 6.0
                + min(chg_pct, 10.0) * 1.5
            )
            passed.append({**m, "score": round(score, 2)})

        elif mode == "bsjp":
            if m["v"] <= 0 or open_p <= 0 or price < open_p or chg_pct <= 0:
                continue
            if val < opts["min_val"]:
                continue
            if not _matches_price_range(price, opts["price_code"]):
                continue
            if opts["vol_req"] and vol_ratio < 1.3:
                continue
            if opts["no_fca"] and price < 51.0:
                continue
            if opts["fresh_move"]:
                if not (1.0 <= chg_pct <= 10.0):
                    continue
                if m.get("effective_up_streak", 0) > 2:
                    continue
                if m.get("rsi") is not None and float(m["rsi"]) >= 75.0:
                    continue
            if opts["near_high_ma"]:
                if from_high_pct > 1.5:
                    continue
                if not ((m5 <= 0 or price > m5) and (m20 <= 0 or price > m20)):
                    continue
            if opts["req_ol"] and not is_ol:
                continue

            score = (
                (30.0 if is_ol else 0.0)
                + (20.0 if is_bo20 else 0.0)
                + (12.0 if m.get("is_dip_gt_dim") else 0.0)
                + max(0.0, 2.0 - from_high_pct) * 12.0
                + min(vol_ratio, 5.0) * 12.0
                + (10.0 if (m200 > 0 and price > m200) else 0.0)
            )
            passed.append({**m, "score": round(score, 2)})

        elif mode == "open_low":
            if not is_ol or m["v"] <= 0 or not (price > open_p or chg_pct > 0):
                continue
            score = (
                min(vol_ratio, 5.0) * 20.0
                + max(0.0, chg_pct) * 3.0
                + max(0.0, 3.0 - from_high_pct) * 5.0
                + (15.0 if is_bo20 else 0.0)
            )
            passed.append({**m, "score": round(score, 2)})

    passed.sort(key=lambda x: x["score"], reverse=True)
    return passed


def format_live_message(
    mode: str,
    items: list[dict[str, Any]],
    latest_bar_date: str,
    today_wib: str,
    clock_wib: str | None,
    scanned_count: int,
    liquid_only: bool = False,
    bsjp_opts: dict[str, Any] | None = None,
) -> str:
    opts = bsjp_opts or parse_bsjp_opts()
    scope_noun = "saham likuid IDX" if liquid_only else "saham IDX"
    if mode == "opening":
        title = "⚡ ALERT AWAL SESI IDX"
        tip = "Cocok untuk memantau lanjutan sesi pagi (09:20–10:30 WIB). Cek bid/offer real-time di Stockbit."
        empty_tip = f"💡 Belum ada {scope_noun} yang memenuhi syarat lonjakan volume/Open=Low di awal sesi."
        max_show = 10
    elif mode == "bsjp":
        title = "🌅 ALERT BSJP SORE IDX"
        tip = "Eksekusi sebelum pre-closing 15:50 WIB. Cek bid/offer real-time di Stockbit. Target cepat +2–5%, SL ketat -2–3%."
        empty_tip = f"💡 Belum ada {scope_noun} yang memenuhi filter BSJP ini. Tekan Ubah Filter BSJP untuk melonggarkan kriteria."
        max_show = 10
    else:
        title = "🟢 SCAN LIVE OPEN = LOW IDX"
        tip = "Selama harga bertahan di atas Open, momentum beli masih terjaga. Jika jebol di bawah Open, disiplin batas rugi."
        empty_tip = f"💡 Tidak ada {scope_noun} yang sedang bertahan Open = Low & menguat saat ini."
        max_show = 12

    time_txt = f"s/d {clock_wib}" if clock_wib else format_date_id(latest_bar_date)
    scanned_txt = f"{scanned_count} likuid" if liquid_only else f"Semua saham IDX ({scanned_count} dipindai)"
    lines = [
        f"<b>{title}</b>",
        f"🕒 Data intraday <b>{html.escape(time_txt)}</b> (jeda ±10–15 mnt) • {scanned_txt}",
    ]
    if mode == "bsjp":
        lines.append(f"⚙️ Filter: <i>{html.escape(_format_bsjp_summary(opts))}</i>")
    if latest_bar_date != today_wib:
        lines.append(
            f"ℹ️ <i>Pasar IDX sedang tutup — menampilkan sesi perdagangan terakhir ({html.escape(format_date_id(latest_bar_date))}).</i>"
        )
    lines.append("")

    top = items[:max_show]
    if not top:
        lines.append(f"ℹ️ Tidak ada {scope_noun} yang memenuhi kriteria {mode.upper()} saat ini.")
        lines.append(empty_tip)
    else:
        lines.append(f"🟢 <b>LOLOS: {len(items)} saham</b> (tampilkan {len(top)} skor tertinggi)")
        for idx, it in enumerate(top, start=1):
            code = str(it["s"])
            link = tradingview_url(str(it["t"]), "idx")
            price_str = format_price_id(float(it["c"]), "Rp")
            chg_sign = "+" if it["chg_pct"] >= 0 else ""
            chg_str = f"{chg_sign}{format_num_id(it['chg_pct'], 1)}%"
            liq_tag = "" if it.get("liq") else " 🔸"
            high_tag = (
                "Di High (0%)"
                if it["from_high_pct"] <= 0.05
                else f"Dekat High (-{format_num_id(it['from_high_pct'], 1)}%)"
            )

            if mode == "open_low":
                open_str = format_price_id(float(it["o"]), "Rp")
                vol_txt = (
                    f"{format_num_id(it['vol_ratio'], 1)}x ({format_num_id(it['vol_pct_daily'], 0)}% harian)"
                    if it["vol_ratio"] > 0
                    else "-"
                )
                extra = "🔥 Breakout 20h • " if it["is_bo20"] else ""
                lines.append(
                    f"{idx}. <a href=\"{link}\"><b>{html.escape(code)}</b></a> | {price_str} ({chg_str}){liq_tag}\n"
                    f"   Open=Low {open_str} • Vol: {vol_txt} • {extra}{high_tag}"
                )
            else:
                gap_sign = "+" if it["gap_pct"] >= 0 else ""
                gap_str = f"Open {gap_sign}{format_num_id(it['gap_pct'], 1)}%"
                ol_or_high = f"🟢 Open=Low | {high_tag}" if it["is_ol"] else high_tag
                if mode == "opening":
                    vol_txt = (
                        f"Vol pagi: {format_num_id(it['vol_pct_daily'], 0)}% dr harian"
                        if it["vol_pct_daily"] > 0
                        else "Vol: -"
                    )
                else:
                    vol_txt = (
                        f"Vol: {format_num_id(it['vol_ratio'], 1)}x rata²"
                        if it["vol_ratio"] > 0
                        else "Vol: -"
                    )
                ma_tag = "🔥 Breakout 20h" if it["is_bo20"] else (
                    "Di atas MA5/20" if (it["m5"] > 0 and it["c"] > it["m5"] and it["m20"] > 0 and it["c"] > it["m20"]) else ""
                )
                dmi_tag = "DI+&gt;DI-" if (mode == "bsjp" and it.get("is_dip_gt_dim")) else ""
                meta_parts = [p for p in (vol_txt, ma_tag, dmi_tag) if p]
                lines.append(
                    f"{idx}. <a href=\"{link}\"><b>{html.escape(code)}</b></a> | {price_str} ({chg_str}){liq_tag}\n"
                    f"   {gap_str} • {ol_or_high} • {' | '.join(meta_parts)}"
                )

        lines.append("")
        if not liquid_only:
            lines.append("<i>🔸 = transaksi harian di bawah batas likuiditas tinggi (hati-hati bid/offer tipis).</i>")
        lines.append(f"<i>{html.escape(tip)}</i>")

    lines.append("<i>Bukan saran investasi.</i>")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Screener Intraday Live, Open=Low, Awal Sesi, BSJP Sore, & Watchlist IDX"
    )
    parser.add_argument(
        "--mode",
        choices=["watchlist", "opening", "bsjp", "open_low"],
        required=True,
    )
    parser.add_argument(
        "--trigger-source",
        choices=["auto", "manual"],
        default="manual",
    )
    parser.add_argument("--snapshot", default="cache/snapshot_idx.json")
    parser.add_argument("--message-id", default="")
    parser.add_argument("--bsjp-opts", default="11110:1:0")
    parser.add_argument("--liquid-only", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    bsjp_opts = parse_bsjp_opts(args.bsjp_opts)

    snapshot_path = Path(args.snapshot)
    if not snapshot_path.is_absolute():
        snapshot_path = (Path(__file__).resolve().parent / snapshot_path).resolve()

    snapshot, selected_stocks, snap_by_ticker = _load_snapshot_stocks(
        str(snapshot_path), liquid_only=args.liquid_only
    )
    selected_tickers = [str(s["t"]) for s in selected_stocks if s.get("t")]

    if args.mode == "watchlist":
        items = evaluate_watchlist(selected_stocks)
        text = format_watchlist_message(
            snapshot, items, len(selected_stocks), liquid_only=args.liquid_only
        )
        reply_markup = _build_detail_keyboard(items, args.mode)
    else:
        today_wib = _now_wib().strftime("%Y-%m-%d")
        clock_wib, _ = _fetch_live_clock_wib()
        latest_bar_date, metrics, scanned_count = _collect_live_metrics(
            selected_tickers, snap_by_ticker
        )

        if args.trigger_source == "auto" and latest_bar_date != today_wib:
            print(
                f"Bursa IDX tutup/libur pada {today_wib} (data terakhir {latest_bar_date}) "
                "— lewati notifikasi otomatis."
            )
            return

        items = evaluate_live_mode(args.mode, metrics, bsjp_opts=bsjp_opts)
        text = format_live_message(
            mode=args.mode,
            items=items,
            latest_bar_date=latest_bar_date,
            today_wib=today_wib,
            clock_wib=clock_wib,
            scanned_count=scanned_count,
            liquid_only=args.liquid_only,
            bsjp_opts=bsjp_opts,
        )
        reply_markup = _build_detail_keyboard(items, args.mode, bsjp_opts_str=bsjp_opts["raw"])

    if args.dry_run:
        print(text)
        print("\n--- INLINE KEYBOARD ---")
        print(json.dumps(reply_markup, ensure_ascii=False))
        return

    _save_live_result_to_github(args.mode, text, reply_markup)
    msg_id_raw = str(args.message_id or "").strip()
    if msg_id_raw.isdigit() and int(msg_id_raw) > 0:
        edit_telegram_message(
            text,
            message_id=int(msg_id_raw),
            parse_mode="HTML",
            reply_markup=reply_markup,
        )
    else:
        send_telegram_message(text, parse_mode="HTML", reply_markup=reply_markup)
    print(f"[IDX {args.mode}] Notifikasi Telegram terkirim ({len(items)} saham lolos).")


if __name__ == "__main__":
    main()
