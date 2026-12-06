"""Pengunduh data saham harian via yfinance dan filter likuiditas."""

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


def fetch_ticker_data(
    ticker: str, period: str = "2y", retries: int = 2, retry_delay: float = 1.5
) -> pd.DataFrame | None:
    """Mengunduh data OHLCV harian dengan auto_adjust=True.

    Mengembalikan None jika gagal atau data kosong, sehingga error pada satu
    ticker tidak menghentikan proses ticker lainnya.
    """
    for attempt in range(retries + 1):
        try:
            df = yf.Ticker(ticker).history(
                period=period,
                interval="1d",
                auto_adjust=True,
                timeout=20,
            )
            if df is None or df.empty:
                if attempt < retries:
                    time.sleep(retry_delay)
                    continue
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
        except Exception:
            if attempt < retries:
                time.sleep(retry_delay)
            else:
                return None
    return None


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
