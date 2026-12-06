"""Pengunduh data saham harian via yfinance (batch cepat + fallback per ticker) dan filter likuiditas."""

from pathlib import Path
import time

import pandas as pd
import yfinance as yf


def load_universe(filepath: str) -> list[str]:
    """Membaca daftar ticker dari file teks (satu ticker per baris)."""
    path = Path(filepath)
    if not path.exists():
        raise FileNotFoundError(f"File universe tidak ditemukan: {filepath}")

    seen: set[str] = set()
    tickers: list[str] = []
    with path.open("r", encoding="utf-8") as f:
        for raw_line in f:
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            ticker = line.upper()
            if ticker not in seen:
                seen.add(ticker)
                tickers.append(ticker)
    return tickers


def _clean_ohlcv(df: pd.DataFrame | None) -> pd.DataFrame | None:
    """Membersihkan DataFrame OHLCV: normalisasi index tanggal, drop NaN Close, sort naik."""
    if df is None or df.empty:
        return None
    if "Close" not in df.columns:
        return None

    df = df.copy()
    idx = pd.DatetimeIndex(df.index)
    if idx.tz is not None:
        idx = idx.tz_localize(None)
    df.index = idx.normalize()
    df = df[~df.index.duplicated(keep="last")]
    df = df.dropna(subset=["Close"]).sort_index()
    if df.empty:
        return None
    return df


def fetch_ticker_data(
    ticker: str, period: str = "2y", retries: int = 2, retry_delay: float = 1.5
) -> pd.DataFrame | None:
    """Mengunduh data OHLCV harian untuk satu ticker dengan auto_adjust=True."""
    for attempt in range(retries + 1):
        try:
            df = yf.Ticker(ticker).history(
                period=period,
                interval="1d",
                auto_adjust=True,
                timeout=20,
            )
            cleaned = _clean_ohlcv(df)
            if cleaned is not None:
                return cleaned
            if attempt < retries:
                time.sleep(retry_delay)
        except Exception:
            if attempt < retries:
                time.sleep(retry_delay)
            else:
                return None
    return None


def fetch_multiple_tickers(
    tickers: list[str],
    period: str = "2y",
    batch_size: int = 50,
    pause_between_batches: float = 0.5,
) -> tuple[dict[str, pd.DataFrame], list[str]]:
    """Mengunduh banyak saham sekaligus dalam batch agar 200+ saham selesai cepat.

    Jika ada ticker yang tidak terunduh di batch, otomatis dicoba ulang satu per satu
    agar error pada satu ticker tidak mengganggu ticker lain.
    """
    data_map: dict[str, pd.DataFrame] = {}
    failed: list[str] = []

    if not tickers:
        return data_map, failed

    for start in range(0, len(tickers), batch_size):
        batch = tickers[start : start + batch_size]
        missing_in_batch: list[str] = []

        if len(batch) == 1:
            df = fetch_ticker_data(batch[0], period=period, retries=1)
            if df is not None:
                data_map[batch[0]] = df
            else:
                failed.append(batch[0])
            continue

        try:
            raw = yf.download(
                tickers=batch,
                period=period,
                interval="1d",
                auto_adjust=True,
                group_by="ticker",
                threads=True,
                progress=False,
                timeout=30,
            )
            if raw is None or raw.empty:
                missing_in_batch = list(batch)
            elif isinstance(raw.columns, pd.MultiIndex):
                level0 = set(raw.columns.get_level_values(0))
                for t in batch:
                    if t in level0:
                        cleaned = _clean_ohlcv(raw[t])
                        if cleaned is not None:
                            data_map[t] = cleaned
                        else:
                            missing_in_batch.append(t)
                    else:
                        missing_in_batch.append(t)
            else:
                # Fallback jika hanya 1 ticker yang dikembalikan tanpa MultiIndex
                missing_in_batch = list(batch)
        except Exception:
            missing_in_batch = list(batch)

        # Coba ulang satu per satu khusus ticker yang gagal di batch
        for t in missing_in_batch:
            df = fetch_ticker_data(t, period=period, retries=1, retry_delay=1.0)
            if df is not None:
                data_map[t] = df
            else:
                failed.append(t)

        if start + batch_size < len(tickers) and pause_between_batches > 0:
            time.sleep(pause_between_batches)

    return data_map, failed


def passes_liquidity_filter(
    df: pd.DataFrame, min_avg_daily_value: float, lookback: int = 20
) -> bool:
    """Cek apakah rata-rata nilai transaksi harian (Close * Volume) >= batas minimum."""
    if min_avg_daily_value <= 0:
        return True
    if df is None or df.empty:
        return False
    if "Close" not in df.columns or "Volume" not in df.columns:
        return False

    recent = df[["Close", "Volume"]].dropna().tail(lookback)
    if len(recent) < min(lookback, 5):
        return False

    avg_value = float((recent["Close"] * recent["Volume"]).mean())
    if pd.isna(avg_value):
        return False
    return avg_value >= float(min_avg_daily_value)
