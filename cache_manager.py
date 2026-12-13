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
from indicators.rsi_oversold import RSIOversoldIndicator
from indicators.volume_spike import VolumeSpikeIndicator


SECTOR_NAME_TO_CODE: dict[str, str] = {
    "Energi": "1",
    "Bahan Baku & Tambang": "2",
    "Jasa Keuangan": "3",
    "Industri": "4",
    "Konsumsi Primer": "5",
    "Konsumsi Siklikal": "6",
    "Properti & Real Estat": "7",
    "Teknologi": "8",
    "Telekomunikasi & Media": "9",
    "Kesehatan": "A",
    "Utilitas": "B",
}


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


def _compute_dmi_adx(df: pd.DataFrame, period: int = 14) -> tuple[float | None, float | None, float | None, bool]:
    """Menghitung Wilder's DMI (DI+, DI-) dan ADX(14) + arah ADX naik/turun."""
    if not all(col in df.columns for col in ("High", "Low", "Close")):
        return None, None, None, False
    sub = df[["High", "Low", "Close"]].dropna()
    if len(sub) < period * 2 + 2:
        return None, None, None, False

    high = sub["High"]
    low = sub["Low"]
    prev_close = sub["Close"].shift(1)

    up_move = high.diff()
    down_move = -low.diff()

    plus_dm = up_move.where((up_move > down_move) & (up_move > 0), 0.0)
    minus_dm = down_move.where((down_move > up_move) & (down_move > 0), 0.0)

    tr = pd.concat(
        [high - low, (high - prev_close).abs(), (low - prev_close).abs()],
        axis=1,
    ).max(axis=1)

    atr = tr.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    smooth_plus = plus_dm.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    smooth_minus = minus_dm.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()

    atr_safe = atr.replace(0.0, pd.NA)
    di_plus = (100.0 * smooth_plus / atr_safe).astype(float)
    di_minus = (100.0 * smooth_minus / atr_safe).astype(float)

    di_sum = (di_plus + di_minus).replace(0.0, pd.NA)
    dx = (100.0 * (di_plus - di_minus).abs() / di_sum).fillna(0.0)
    adx_series = dx.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()

    dip_val = di_plus.iloc[-1]
    dim_val = di_minus.iloc[-1]
    adx_now = adx_series.iloc[-1]
    adx_prev = adx_series.iloc[-2]
    if any(pd.isna(v) for v in (dip_val, dim_val, adx_now, adx_prev)):
        return None, None, None, False

    return (
        round(float(dip_val), 1),
        round(float(dim_val), 1),
        round(float(adx_now), 1),
        bool(float(adx_now) > float(adx_prev)),
    )


def _compute_stoch_rsi(closes: pd.Series, rsi_period: int = 14, stoch_period: int = 14, smooth_k: int = 3) -> float | None:
    """Menghitung Stochastic RSI K (0-100)."""
    if len(closes) < rsi_period + stoch_period + smooth_k + 2:
        return None
    delta = closes.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)
    avg_gain = gain.ewm(alpha=1.0 / rsi_period, min_periods=rsi_period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1.0 / rsi_period, min_periods=rsi_period, adjust=False).mean()

    rs = avg_gain / avg_loss.replace(0.0, pd.NA)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    rsi = rsi.where(avg_loss != 0.0, 100.0).fillna(50.0)

    r_min = rsi.rolling(stoch_period).min()
    r_max = rsi.rolling(stoch_period).max()
    denom = (r_max - r_min).replace(0.0, pd.NA)
    stoch_raw = (100.0 * (rsi - r_min) / denom).fillna(50.0)
    k_val = stoch_raw.rolling(smooth_k).mean().iloc[-1]
    if pd.isna(k_val):
        return None
    return round(float(k_val), 1)


def _compute_historical_stats(
    closes: pd.Series,
    sma5_s: pd.Series,
    sma20_s: pd.Series,
    sma21_s: pd.Series,
    is_below_sma21: bool,
    is_down_today: bool,
    is_up_today: bool,
    forward_days: int = 10,
) -> dict[str, Any]:
    """Menghitung peluang naik 10 hari ke depan dari pola serupa 2 tahun terakhir (tanpa look-ahead)."""
    n = len(closes)
    if n < 40:
        return {"hn": 0, "hwr": None, "hup": None, "hdn": None}

    c_vals = closes.to_numpy(dtype=float)
    s5_vals = sma5_s.to_numpy(dtype=float)
    s20_vals = sma20_s.to_numpy(dtype=float)
    s21_vals = sma21_s.to_numpy(dtype=float)

    returns: list[float] = []
    last_match_idx = -10

    for i in range(21, n - forward_days):
        if i - last_match_idx < 5:
            continue
        ci = c_vals[i]
        c_prev = c_vals[i - 1]
        if ci <= 0 or c_prev <= 0:
            continue

        if is_below_sma21:
            if pd.isna(s21_vals[i]) or ci >= s21_vals[i]:
                continue
            if is_down_today and ci >= c_prev:
                continue
            if not is_down_today and is_up_today and ci <= c_prev:
                continue
        else:
            if pd.isna(s20_vals[i]) or pd.isna(s5_vals[i]):
                continue
            if ci < s20_vals[i] or ci <= s5_vals[i]:
                continue

        fut = c_vals[i + forward_days]
        ret = ((fut - ci) / ci) * 100.0
        returns.append(ret)
        last_match_idx = i

    if not returns:
        return {"hn": 0, "hwr": None, "hup": None, "hdn": None}

    wins = [r for r in returns if r > 0]
    losses = [r for r in returns if r <= 0]
    win_rate = round((len(wins) / len(returns)) * 100.0, 1)
    avg_up = round(sum(wins) / len(wins), 1) if wins else None
    avg_dn = round(sum(losses) / len(losses), 1) if losses else None
    return {"hn": len(returns), "hwr": win_rate, "hup": avg_up, "hdn": avg_dn}


def build_market_snapshot(
    market_key: str,
    tickers: list[str],
    data_map: dict[str, pd.DataFrame],
    failed_tickers: list[str],
    config: dict[str, Any],
    fundamentals_dir: Path | None = None,
) -> dict[str, Any]:
    """Membangun snapshot JSON ringan berisi indikator siap-scan untuk bot Telegram instan."""
    market_cfg = (config.get("markets") or {}).get(market_key, {})
    data_cfg = config.get("data") or {}
    min_days = int(data_cfg.get("min_trading_days", 252))
    min_avg_val = float(market_cfg.get("min_avg_daily_value", 0))
    liq_lookback = int(market_cfg.get("liquidity_lookback", 20))
    currency = str(market_cfg.get("currency", ""))
    exit_cfg = config.get("exit_rules") or {}
    display_cfg = config.get("display") or {}
    ind_cfg = config.get("indicators") or {}

    stop_loss_pct = float(exit_cfg.get("stop_loss_pct", 0.07))
    rsi_ind = RSIOversoldIndicator(ind_cfg.get("rsi_oversold") or {})
    vol_ind = VolumeSpikeIndicator(ind_cfg.get("volume_spike") or {})

    ref_dates = detect_market_reference_dates(data_map, lookback=20)
    as_of_date = ref_dates[-1] if ref_dates else datetime.now(timezone.utc).strftime("%Y-%m-%d")
    ref_date_set = set(ref_dates)

    # Muat data fundamental & profil sektor mingguan jika tersedia di cache/
    fund_dir = fundamentals_dir or (Path(__file__).resolve().parent / "cache")
    fund_path = fund_dir / f"fundamentals_{market_key}.json"
    fund_map: dict[str, dict[str, Any]] = {}
    if fund_path.exists():
        try:
            loaded_f = json.loads(fund_path.read_text(encoding="utf-8"))
            if isinstance(loaded_f, dict):
                fund_map = loaded_f
        except Exception:
            fund_map = {}

    prof_path = fund_dir / f"profiles_{market_key}.json"
    prof_map: dict[str, dict[str, Any]] = {}
    if prof_path.exists():
        try:
            loaded_p = json.loads(prof_path.read_text(encoding="utf-8"))
            if isinstance(loaded_p, dict):
                prof_map = loaded_p
        except Exception:
            prof_map = {}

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

            last_ts = closes.index[-1]
            last_date = pd.Timestamp(last_ts).strftime("%Y-%m-%d")

            last_row = df.loc[last_ts]
            if isinstance(last_row, pd.DataFrame):
                last_row = last_row.iloc[-1]

            def _safe_float(val: Any) -> float | None:
                if val is None or pd.isna(val):
                    return None
                try:
                    return float(val)
                except Exception:
                    return None

            last_open = _safe_float(last_row.get("Open"))
            last_high = _safe_float(last_row.get("High"))
            last_low = _safe_float(last_row.get("Low"))
            raw_vol = _safe_float(last_row.get("Volume"))
            last_vol = int(round(raw_vol)) if raw_vol is not None and raw_vol >= 0 else 0

            prev_close = float(closes.iloc[-2]) if len(closes) >= 2 else last_close
            day_chg_pct = (
                round(((last_close - prev_close) / prev_close) * 100.0, 2)
                if prev_close > 0
                else 0.0
            )
            is_open_low = bool(
                last_open is not None
                and last_low is not None
                and last_open > 0
                and last_low > 0
                and abs(last_open - last_low) <= max(1e-6, last_open * 0.0005)
                and last_close >= last_open
            )
            recent_dates = {
                pd.Timestamp(d).strftime("%Y-%m-%d") for d in closes.index[-25:]
            }
            missing_ref = len(ref_date_set - recent_dates) if ref_date_set else 0
            has_gap = (missing_ref >= 2) or (bool(ref_dates) and last_date < as_of_date)
            if has_gap:
                gap_count += 1

            sma5_s = closes.rolling(5).mean()
            sma20_s = closes.rolling(20).mean()
            sma21_s = closes.rolling(21).mean()
            sma5 = float(sma5_s.iloc[-1])
            sma20 = float(sma20_s.iloc[-1])
            std20 = float(closes.rolling(20).std(ddof=0).iloc[-1])
            sma21 = float(sma21_s.iloc[-1])
            sma63 = float(closes.rolling(63).mean().iloc[-1])
            sma200 = float(closes.rolling(200).mean().iloc[-1])
            sma252 = float(closes.rolling(252).mean().iloc[-1])
            if any(pd.isna(v) for v in (sma5, sma20, std20, sma21, sma63, sma200, sma252)):
                continue

            bb_upper = sma20 + 2.0 * std20
            bb_lower = max(0.0, sma20 - 2.0 * std20)
            highs = df["High"].dropna() if "High" in df.columns else closes
            lows = df["Low"].dropna() if "Low" in df.columns else closes
            hi20_val = highs.shift(1).rolling(20).max().iloc[-1]
            hi20 = float(hi20_val) if not pd.isna(hi20_val) else last_close
            hi60_val = highs.shift(1).rolling(60).max().iloc[-1]
            hi60 = float(hi60_val) if not pd.isna(hi60_val) else hi20
            sup10_val = lows.tail(10).min()
            sup10 = float(sup10_val) if not pd.isna(sup10_val) else last_close

            ma_below = sum(1 for v in (sma5, sma21, sma63, sma252) if last_close < v)

            down_streak = 0
            for idx in range(len(closes) - 1, 0, -1):
                if float(closes.iloc[idx]) < float(closes.iloc[idx - 1]):
                    down_streak += 1
                else:
                    break

            up_streak = 0
            for idx in range(len(closes) - 1, 0, -1):
                if float(closes.iloc[idx]) > float(closes.iloc[idx - 1]):
                    up_streak += 1
                else:
                    break

            _, rsi_info = rsi_ind.check_entry(df)
            rsi14 = rsi_info.get("rsi")
            _, vol_info = vol_ind.check_entry(df)
            vol_ratio = vol_info.get("ratio")
            avg_vol20 = (
                int(round(float(vol_info["avg_volume"])))
                if vol_info.get("avg_volume")
                else 0
            )
            dip, dim, adx_val, adx_up = _compute_dmi_adx(df, period=14)
            srsi = _compute_stoch_rsi(closes)
            hist_stats = _compute_historical_stats(
                closes=closes,
                sma5_s=sma5_s,
                sma20_s=sma20_s,
                sma21_s=sma21_s,
                is_below_sma21=last_close < sma21,
                is_down_today=down_streak > 0,
                is_up_today=up_streak > 0,
                forward_days=10,
            )

            is_liquid = passes_liquidity_filter(df, min_avg_val, liq_lookback)
            if is_liquid:
                liquid_count += 1

            short_code = ticker[:-3] if ticker.endswith(".JK") else ticker
            f_data = fund_map.get(short_code) or {}
            sec_name = str((prof_map.get(short_code) or {}).get("sec") or "")
            sec_code = SECTOR_NAME_TO_CODE.get(sec_name, "")
            stocks.append(
                {
                    "t": ticker,
                    "s": short_code,
                    "sc": sec_code,
                    "d": last_date,
                    "o": round(last_open, 4) if last_open is not None else None,
                    "h": round(last_high, 4) if last_high is not None else None,
                    "l": round(last_low, 4) if last_low is not None else None,
                    "c": round(last_close, 4),
                    "v": last_vol,
                    "v20": avg_vol20,
                    "ch": day_chg_pct,
                    "ol": is_open_low,
                    "m5": round(sma5, 4),
                    "m20": round(sma20, 4),
                    "m21": round(sma21, 4),
                    "m63": round(sma63, 4),
                    "m200": round(sma200, 4),
                    "m252": round(sma252, 4),
                    "bbu": round(bb_upper, 4),
                    "bbl": round(bb_lower, 4),
                    "hi20": round(hi20, 4),
                    "hi60": round(hi60, 4),
                    "sup10": round(sup10, 4),
                    "mb": ma_below,
                    "ds": down_streak,
                    "us": up_streak,
                    "rsi": round(float(rsi14), 2) if rsi14 is not None else None,
                    "srsi": srsi,
                    "dip": dip,
                    "dim": dim,
                    "adx": adx_val,
                    "adx_u": adx_up,
                    "vr": round(float(vol_ratio), 2) if vol_ratio is not None else None,
                    "hn": hist_stats["hn"],
                    "hwr": hist_stats["hwr"],
                    "hup": hist_stats["hup"],
                    "hdn": hist_stats["hdn"],
                    "pe": f_data.get("pe"),
                    "pbv": f_data.get("pbv"),
                    "roe": f_data.get("roe"),
                    "dy": f_data.get("dy"),
                    "mc": f_data.get("mc"),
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
            "stop_loss_pct": stop_loss_pct,
            "liquidity_filter_default": bool(market_cfg.get("liquidity_filter_enabled", False)),
            "rsi_threshold": float((ind_cfg.get("rsi_oversold") or {}).get("threshold", 35)),
            "vol_multiplier": float((ind_cfg.get("volume_spike") or {}).get("multiplier", 1.5)),
            "min_ma_above": int((ind_cfg.get("ma_pullback") or {}).get("min_ma_above", 3)),
            "many_signals_warning_threshold": int(
                display_cfg.get("many_signals_warning_threshold", 15)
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
