"""Cache SQLite lokal untuk data OHLCV harian (unduh paralel & inkremental) + generator snapshot JSON."""

from collections import Counter
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import time
from typing import Any

import pandas as pd
import yfinance as yf

from data_fetcher import _clean_ohlcv, fetch_ticker_data, passes_liquidity_filter
from indicators import compute_atr
from indicators.rsi_oversold import RSIOversoldIndicator
from indicators.volume_spike import VolumeSpikeIndicator


def init_cache_db(db_path: str) -> sqlite3.Connection:
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS prices (
            ticker TEXT NOT NULL,
            date TEXT NOT NULL,
            open REAL,
            high REAL,
            low REAL,
            close REAL NOT NULL,
            volume REAL,
            PRIMARY KEY (ticker, date)
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_prices_ticker ON prices(ticker)")
    conn.commit()
    return conn


def get_cached_summary(conn: sqlite3.Connection) -> dict[str, tuple[str, int]]:
    """Mengembalikan {ticker: (tanggal_terakhir, jumlah_bar)} yang ada di SQLite."""
    cur = conn.execute("SELECT ticker, MAX(date), COUNT(*) FROM prices GROUP BY ticker")
    return {row[0]: (str(row[1]), int(row[2])) for row in cur.fetchall() if row[1]}


def upsert_dataframe(conn: sqlite3.Connection, ticker: str, df: pd.DataFrame) -> None:
    if df is None or df.empty:
        return
    rows: list[tuple[Any, ...]] = []
    for dt, row in df.iterrows():
        close_val = row.get("Close")
        if pd.isna(close_val):
            continue
        rows.append(
            (
                ticker,
                pd.Timestamp(dt).strftime("%Y-%m-%d"),
                None if pd.isna(row.get("Open")) else float(row["Open"]),
                None if pd.isna(row.get("High")) else float(row["High"]),
                None if pd.isna(row.get("Low")) else float(row["Low"]),
                float(close_val),
                0.0 if pd.isna(row.get("Volume")) else float(row["Volume"]),
            )
        )
    if not rows:
        return
    conn.executemany(
        """
        INSERT OR REPLACE INTO prices (ticker, date, open, high, low, close, volume)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        rows,
    )
    conn.commit()


def load_dataframe_from_cache(
    conn: sqlite3.Connection, ticker: str, limit_days: int = 550
) -> pd.DataFrame | None:
    cur = conn.execute(
        """
        SELECT date, open, high, low, close, volume
        FROM prices
        WHERE ticker = ?
        ORDER BY date DESC
        LIMIT ?
        """,
        (ticker, limit_days),
    )
    rows = cur.fetchall()
    if not rows:
        return None
    rows.reverse()
    df = pd.DataFrame(rows, columns=["Date", "Open", "High", "Low", "Close", "Volume"])
    df["Date"] = pd.to_datetime(df["Date"])
    df = df.set_index("Date").sort_index()
    return df


def _download_batch(
    tickers: list[str],
    period: str | None = None,
    start: str | None = None,
    batch_size: int = 60,
) -> tuple[dict[str, pd.DataFrame], list[str]]:
    """Mengunduh batch ticker secara paralel via yfinance dengan fallback per ticker."""
    result: dict[str, pd.DataFrame] = {}
    failed: list[str] = []

    for i in range(0, len(tickers), batch_size):
        batch = tickers[i : i + batch_size]
        missing: list[str] = []

        if len(batch) == 1:
            t = batch[0]
            try:
                if start:
                    raw_single = yf.Ticker(t).history(
                        start=start, interval="1d", auto_adjust=True, timeout=20
                    )
                    cleaned = _clean_ohlcv(raw_single)
                else:
                    cleaned = fetch_ticker_data(t, period=period or "2y", retries=1)
                if cleaned is not None:
                    result[t] = cleaned
                else:
                    failed.append(t)
            except Exception:
                failed.append(t)
            continue

        try:
            kwargs: dict[str, Any] = {
                "tickers": batch,
                "interval": "1d",
                "auto_adjust": True,
                "group_by": "ticker",
                "threads": True,
                "progress": False,
                "timeout": 30,
            }
            if start:
                kwargs["start"] = start
            else:
                kwargs["period"] = period or "2y"

            raw = yf.download(**kwargs)
            if raw is None or raw.empty:
                missing = list(batch)
            elif isinstance(raw.columns, pd.MultiIndex):
                level0 = set(raw.columns.get_level_values(0))
                for t in batch:
                    if t in level0:
                        cleaned = _clean_ohlcv(raw[t])
                        if cleaned is not None:
                            result[t] = cleaned
                        else:
                            missing.append(t)
                    else:
                        missing.append(t)
            else:
                missing = list(batch)
        except Exception:
            missing = list(batch)

        for t in missing:
            try:
                if start:
                    raw_single = yf.Ticker(t).history(
                        start=start, interval="1d", auto_adjust=True, timeout=15
                    )
                    cleaned = _clean_ohlcv(raw_single)
                else:
                    cleaned = fetch_ticker_data(t, period=period or "2y", retries=1)
                if cleaned is not None:
                    result[t] = cleaned
                else:
                    failed.append(t)
            except Exception:
                failed.append(t)

        if i + batch_size < len(tickers):
            time.sleep(0.4)

    return result, failed


def update_market_cache(
    db_path: str,
    tickers: list[str],
    period: str = "2y",
    min_trading_days: int = 252,
) -> tuple[dict[str, pd.DataFrame], list[str]]:
    """Memperbarui cache SQLite secara inkremental (hanya data baru) dan mengembalikan data_map."""
    conn = init_cache_db(db_path)
    try:
        summary = get_cached_summary(conn)
        today_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        full_fetch: list[str] = []
        inc_groups: dict[str, list[str]] = {}

        for t in tickers:
            info = summary.get(t)
            if info is None or info[1] < min_trading_days:
                full_fetch.append(t)
            else:
                last_date_str = info[0]
                if last_date_str >= today_str:
                    continue
                # Ambil mundur 3 hari agar revisi data penutupan tetap akurat
                start_dt = (
                    datetime.strptime(last_date_str, "%Y-%m-%d") - timedelta(days=3)
                ).strftime("%Y-%m-%d")
                inc_groups.setdefault(start_dt, []).append(t)

        failed_tickers: list[str] = []

        if full_fetch:
            print(f"  Mengunduh penuh {len(full_fetch)} saham (period={period})...")
            fetched, fail_full = _download_batch(full_fetch, period=period)
            for t, df in fetched.items():
                upsert_dataframe(conn, t, df)
            failed_tickers.extend(fail_full)

        for start_dt, group_tickers in sorted(inc_groups.items()):
            print(
                f"  Mengunduh inkremental {len(group_tickers)} saham sejak {start_dt}..."
            )
            fetched, fail_inc = _download_batch(group_tickers, start=start_dt)
            for t, df in fetched.items():
                upsert_dataframe(conn, t, df)
            # Hanya tandai gagal jika saham benar-benar tidak ada di cache sama sekali
            for t in fail_inc:
                if t not in summary:
                    failed_tickers.append(t)

        data_map: dict[str, pd.DataFrame] = {}
        for t in tickers:
            df = load_dataframe_from_cache(conn, t)
            if df is not None and not df.empty:
                data_map[t] = df
            elif t not in failed_tickers:
                failed_tickers.append(t)

        return data_map, sorted(set(failed_tickers))
    finally:
        conn.close()


def load_market_from_cache(
    db_path: str, tickers: list[str]
) -> dict[str, pd.DataFrame]:
    """Membaca data semua ticker dari cache SQLite lokal tanpa mengunduh jaringan."""
    if not Path(db_path).exists():
        return {}
    conn = init_cache_db(db_path)
    try:
        out: dict[str, pd.DataFrame] = {}
        for t in tickers:
            df = load_dataframe_from_cache(conn, t)
            if df is not None and not df.empty:
                out[t] = df
        return out
    finally:
        conn.close()


def detect_market_reference_dates(
    data_map: dict[str, pd.DataFrame], lookback: int = 20
) -> list[str]:
    """Menentukan kalender 20 hari bursa terakhir pasar berdasarkan mayoritas saham."""
    date_counter: Counter[str] = Counter()
    for df in data_map.values():
        if df is None or df.empty:
            continue
        for dt in df.index[-lookback:]:
            date_counter[pd.Timestamp(dt).strftime("%Y-%m-%d")] += 1

    if not date_counter:
        return []
    threshold = max(1, int(len(data_map) * 0.4))
    common_dates = sorted([d for d, cnt in date_counter.items() if cnt >= threshold])
    return common_dates[-lookback:]


def build_market_snapshot(
    market_key: str,
    tickers: list[str],
    data_map: dict[str, pd.DataFrame],
    failed_tickers: list[str],
    config: dict[str, Any],
) -> dict[str, Any]:
    """Membangun snapshot JSON ringan berisi indikator siap-scan untuk bot Telegram instan."""
    market_cfg = (config.get("markets") or {}).get(market_key, {})
    data_cfg = config.get("data") or {}
    min_days = int(data_cfg.get("min_trading_days", 252))
    min_avg_val = float(market_cfg.get("min_avg_daily_value", 0))
    liq_lookback = int(market_cfg.get("liquidity_lookback", 20))
    currency = str(market_cfg.get("currency", ""))
    risk_cfg = config.get("risk_management") or {}
    filter_cfg = config.get("signal_filters") or {}
    ind_cfg = config.get("indicators") or {}

    total_fee_pct = float(
        market_cfg.get("total_fee_pct", risk_cfg.get("default_total_fee_pct", 0.004))
    )
    atr_period = int(risk_cfg.get("atr_period", 14))
    atr_mult = float(risk_cfg.get("atr_sl_multiplier", 2.0))

    rsi_ind = RSIOversoldIndicator(ind_cfg.get("rsi_oversold") or {})
    vol_ind = VolumeSpikeIndicator(ind_cfg.get("volume_spike") or {})

    ref_dates = detect_market_reference_dates(data_map, lookback=20)
    as_of_date = ref_dates[-1] if ref_dates else datetime.now(timezone.utc).strftime("%Y-%m-%d")
    ref_date_set = set(ref_dates)

    stocks: list[dict[str, Any]] = []
    short_history_count = 0
    liquid_count = 0
    gap_count = 0

    for ticker in tickers:
        df = data_map.get(ticker)
        if df is None or df.empty or "Close" not in df.columns:
            continue

        try:
            closes = df["Close"].dropna()
            if len(closes) < min_days:
                short_history_count += 1
                continue

            last_close = float(closes.iloc[-1])
            if last_close <= 0:
                continue

            last_date = pd.Timestamp(closes.index[-1]).strftime("%Y-%m-%d")
            recent_dates = {
                pd.Timestamp(d).strftime("%Y-%m-%d") for d in closes.index[-25:]
            }
            missing_ref = len(ref_date_set - recent_dates) if ref_date_set else 0
            has_gap = (missing_ref >= 2) or (bool(ref_dates) and last_date < as_of_date)
            if has_gap:
                gap_count += 1

            sma5 = float(closes.rolling(5).mean().iloc[-1])
            sma21 = float(closes.rolling(21).mean().iloc[-1])
            sma63 = float(closes.rolling(63).mean().iloc[-1])
            sma252 = float(closes.rolling(252).mean().iloc[-1])
            if any(pd.isna(v) for v in (sma5, sma21, sma63, sma252)):
                continue

            ma_below = sum(1 for v in (sma5, sma21, sma63, sma252) if last_close < v)

            down_streak = 0
            for idx in range(len(closes) - 1, 0, -1):
                if float(closes.iloc[idx]) < float(closes.iloc[idx - 1]):
                    down_streak += 1
                else:
                    break

            atr14 = compute_atr(df, period=atr_period)
            _, rsi_info = rsi_ind.check_entry(df)
            rsi14 = rsi_info.get("rsi")
            _, vol_info = vol_ind.check_entry(df)
            vol_ratio = vol_info.get("ratio")

            is_liquid = passes_liquidity_filter(df, min_avg_val, liq_lookback)
            if is_liquid:
                liquid_count += 1

            short_code = ticker[:-3] if ticker.endswith(".JK") else ticker
            stocks.append(
                {
                    "t": ticker,
                    "s": short_code,
                    "d": last_date,
                    "c": round(last_close, 4),
                    "m5": round(sma5, 4),
                    "m21": round(sma21, 4),
                    "m63": round(sma63, 4),
                    "m252": round(sma252, 4),
                    "mb": ma_below,
                    "ds": down_streak,
                    "atr": round(atr14, 4) if atr14 is not None else None,
                    "rsi": round(float(rsi14), 2) if rsi14 is not None else None,
                    "vr": round(float(vol_ratio), 2) if vol_ratio is not None else None,
                    "liq": is_liquid,
                    "gap": has_gap,
                }
            )
        except Exception:
            # Error pada satu saham tidak boleh menggagalkan seluruh scan
            continue

    return {
        "market": market_key,
        "currency": currency,
        "as_of_date": as_of_date,
        "updated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "total_universe": len(tickers),
        "valid_count": len(stocks),
        "liquid_count": liquid_count,
        "short_history_count": short_history_count,
        "gap_count": gap_count,
        "failed_tickers": failed_tickers,
        "settings": {
            "total_fee_pct": total_fee_pct,
            "atr_sl_multiplier": atr_mult,
            "rsi_threshold": float((ind_cfg.get("rsi_oversold") or {}).get("threshold", 35)),
            "vol_multiplier": float((ind_cfg.get("volume_spike") or {}).get("multiplier", 1.5)),
            "min_ma_above": int((ind_cfg.get("ma_pullback") or {}).get("min_ma_above", 3)),
            "filters_enabled": bool(filter_cfg.get("enabled", True)),
            "min_net_profit_pct": float(filter_cfg.get("min_net_profit_pct", 3.0)),
            "max_net_profit_pct": float(filter_cfg.get("max_net_profit_pct", 15.0)),
            "min_rr": float(filter_cfg.get("min_rr", 1.5)),
            "many_signals_warning_threshold": int(
                filter_cfg.get("many_signals_warning_threshold", 15)
            ),
        },
        "stocks": stocks,
    }


def save_snapshot(snapshot: dict[str, Any], filepath: str) -> None:
    p = Path(filepath)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(
        json.dumps(snapshot, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
