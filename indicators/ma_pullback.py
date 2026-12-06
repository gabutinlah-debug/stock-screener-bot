"""Indikator utama: MA Pullback dengan syarat Close < SMA21 dan consecutive down streak."""

from typing import Any

import pandas as pd

from indicators.base import BaseIndicator


class MAPullbackIndicator(BaseIndicator):
    """Mencari saham yang sedang turun di bawah mayoritas Moving Average harian.

    Syarat ENTRY (semua menggunakan harga Close harian pada bar terakhir):
    a) Close < minimal `min_ma_above` (default 3) dari 4 SMA: 5, 21, 63, 252.
    b) Close < SMA 21 (wajib agar target TP = SMA 21 selalu berada di atas harga).
    c) Close hari ini < Close hari sebelumnya minimal `min_down_streak` hari
       berturut-turut (default 1).
    """

    name = "ma_pullback"

    def check_entry(self, df: pd.DataFrame) -> tuple[bool, dict[str, Any]]:
        ma_periods: list[int] = list(self.params.get("ma_periods", [5, 21, 63, 252]))
        min_ma_above: int = int(self.params.get("min_ma_above", 3))
        min_down_streak: int = int(self.params.get("min_down_streak", 1))
        reference_ma: int = int(self.params.get("reference_ma", 21))
        require_below_sma21: bool = bool(self.params.get("require_below_sma21", True))

        if df is None or df.empty or "Close" not in df.columns:
            return False, {"reason": "data_kosong"}

        closes = df["Close"].dropna()
        max_period = max(ma_periods) if ma_periods else 252
        if len(closes) < max(max_period, min_down_streak + 1, 252):
            return False, {"reason": "bar_kurang", "bars": len(closes)}

        last_close = float(closes.iloc[-1])

        ma_values: dict[int, float] = {}
        ma_above_count = 0
        for period in ma_periods:
            sma_series = closes.rolling(window=period).mean()
            sma_val = sma_series.iloc[-1]
            if pd.isna(sma_val):
                return False, {"reason": f"sma_{period}_nan"}
            sma_float = float(sma_val)
            ma_values[period] = sma_float
            if last_close < sma_float:
                ma_above_count += 1

        # Hitung panjang streak turun (Close[t] < Close[t-1]) dari bar terakhir ke belakang
        down_streak = 0
        for idx in range(len(closes) - 1, 0, -1):
            if float(closes.iloc[idx]) < float(closes.iloc[idx - 1]):
                down_streak += 1
            else:
                break

        ref_sma = ma_values.get(reference_ma)
        if ref_sma is None:
            ref_sma_val = closes.rolling(window=reference_ma).mean().iloc[-1]
            ref_sma = float(ref_sma_val) if not pd.isna(ref_sma_val) else last_close

        dist_sma21_pct = (
            ((last_close - ref_sma) / ref_sma) * 100.0 if ref_sma > 0 else 0.0
        )

        below_sma21_ok = (last_close < ref_sma) if require_below_sma21 else True
        triggered = (
            (ma_above_count >= min_ma_above)
            and below_sma21_ok
            and (down_streak >= min_down_streak)
        )
        detail: dict[str, Any] = {
            "ma_above_count": ma_above_count,
            "ma_total": len(ma_periods),
            "down_streak": down_streak,
            "close": last_close,
            "sma_21": ref_sma,
            "dist_sma21_pct": dist_sma21_pct,
            "ma_values": ma_values,
        }
        return triggered, detail
