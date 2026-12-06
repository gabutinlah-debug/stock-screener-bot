"""Indikator tambahan: Lonjakan Volume (Volume Spike)."""

from typing import Any

import pandas as pd

from indicators.base import BaseIndicator


class VolumeSpikeIndicator(BaseIndicator):
    """Mendeteksi volume hari ini yang melebihi X kali rata-rata N hari sebelumnya."""

    name = "volume_spike"

    def check_entry(self, df: pd.DataFrame) -> tuple[bool, dict[str, Any]]:
        lookback: int = int(self.params.get("lookback", 20))
        multiplier: float = float(self.params.get("multiplier", 1.5))

        if df is None or df.empty or "Volume" not in df.columns:
            return False, {"reason": "data_kosong"}

        volumes = df["Volume"].dropna()
        if len(volumes) < lookback + 1:
            return False, {"reason": "bar_kurang", "bars": len(volumes)}

        today_vol = float(volumes.iloc[-1])
        # Gunakan shift(1) agar rata-rata pembanding tidak tercampur volume hari ini
        avg_vol_val = volumes.shift(1).rolling(window=lookback).mean().iloc[-1]
        if pd.isna(avg_vol_val) or float(avg_vol_val) <= 0.0:
            return False, {"reason": "avg_volume_invalid"}

        avg_vol = float(avg_vol_val)
        ratio = today_vol / avg_vol
        triggered = ratio > multiplier

        return triggered, {
            "volume": today_vol,
            "avg_volume": avg_vol,
            "ratio": ratio,
            "multiplier": multiplier,
        }
