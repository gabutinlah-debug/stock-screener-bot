"""Indikator tambahan: RSI Oversold (Wilder's RSI)."""

from typing import Any

import pandas as pd

from indicators.base import BaseIndicator


class RSIOversoldIndicator(BaseIndicator):
    """Mendeteksi kondisi jenuh jual saat RSI(period) < threshold."""

    name = "rsi_oversold"

    def check_entry(self, df: pd.DataFrame) -> tuple[bool, dict[str, Any]]:
        period: int = int(self.params.get("period", 14))
        threshold: float = float(self.params.get("threshold", 35.0))

        if df is None or df.empty or "Close" not in df.columns:
            return False, {"reason": "data_kosong"}

        closes = df["Close"].dropna()
        if len(closes) < period + 1:
            return False, {"reason": "bar_kurang", "bars": len(closes)}

        delta = closes.diff()
        gain = delta.clip(lower=0.0)
        loss = (-delta).clip(lower=0.0)

        avg_gain = gain.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
        avg_loss = loss.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()

        last_gain = float(avg_gain.iloc[-1])
        last_loss = float(avg_loss.iloc[-1])

        if pd.isna(last_gain) or pd.isna(last_loss):
            return False, {"reason": "rsi_nan"}

        if last_loss == 0.0:
            rsi_val = 100.0 if last_gain > 0.0 else 50.0
        else:
            rs = last_gain / last_loss
            rsi_val = 100.0 - (100.0 / (1.0 + rs))

        triggered = rsi_val < threshold
        return triggered, {
            "rsi": rsi_val,
            "period": period,
            "threshold": threshold,
        }
