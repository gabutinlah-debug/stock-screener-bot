"""Registry indikator, evaluator kombinasi AND/OR, skor pengurutan, dan aturan exit global."""

from typing import Any

import pandas as pd

from indicators.base import BaseIndicator
from indicators.ma_pullback import MAPullbackIndicator
from indicators.rsi_oversold import RSIOversoldIndicator
from indicators.volume_spike import VolumeSpikeIndicator

INDICATOR_REGISTRY: dict[str, type[BaseIndicator]] = {
    "ma_pullback": MAPullbackIndicator,
    "rsi_oversold": RSIOversoldIndicator,
    "volume_spike": VolumeSpikeIndicator,
}


def load_enabled_indicators(config: dict[str, Any]) -> list[BaseIndicator]:
    """Membuat instance semua indikator yang berstatus `enabled: true` di config."""
    indicators_cfg = config.get("indicators", {}) or {}
    enabled: list[BaseIndicator] = []

    for key, raw_params in indicators_cfg.items():
        if not isinstance(raw_params, dict):
            continue
        if not raw_params.get("enabled", False):
            continue
        cls = INDICATOR_REGISTRY.get(key)
        if cls is None:
            raise ValueError(
                f"Indikator '{key}' di config.yaml belum terdaftar di INDICATOR_REGISTRY."
            )
        params = {k: v for k, v in raw_params.items() if k != "enabled"}
        enabled.append(cls(params=params))

    return enabled


def compute_signal_score(
    dist_sma21_pct: float,
    rsi14: float | None,
    vol_ratio: float | None,
    down_streak: int,
) -> float:
    """Skor untuk MENGURUTKAN sinyal (bukan menentukan lolos).

    Makin tinggi jika jarak di bawah SMA21 makin jauh, RSI rendah,
    volume spike besar, dan jumlah hari turun berturut-turut makin panjang.
    """
    score = 0.0
    below_pct = max(0.0, -float(dist_sma21_pct))
    score += min(below_pct, 15.0) * 2.0

    if rsi14 is not None:
        score += max(0.0, 50.0 - float(rsi14)) * 0.8

    if vol_ratio is not None and vol_ratio > 1.0:
        score += min(float(vol_ratio) - 1.0, 2.0) * 10.0

    score += min(max(int(down_streak), 0), 5) * 3.0
    return round(score, 2)


def evaluate_entry(
    df: pd.DataFrame,
    indicators: list[BaseIndicator],
    combine_mode: str = "AND",
) -> tuple[bool, list[str], dict[str, dict[str, Any]]]:
    """Menilai seluruh indikator aktif dengan mode AND atau OR."""
    if not indicators:
        return False, [], {}

    mode = str(combine_mode or "AND").strip().upper()
    if mode not in {"AND", "OR"}:
        raise ValueError(f"combine_mode harus 'AND' atau 'OR', bukan '{combine_mode}'.")

    triggered_names: list[str] = []
    details: dict[str, dict[str, Any]] = {}
    all_passed = True

    for ind in indicators:
        passed, info = ind.check_entry(df)
        details[ind.name] = info
        if passed:
            triggered_names.append(ind.name)
        else:
            all_passed = False

    if mode == "AND":
        final_entry = all_passed and len(triggered_names) == len(indicators)
    else:
        final_entry = len(triggered_names) > 0

    return final_entry, triggered_names, details


def check_global_exit(
    df: pd.DataFrame,
    signal: dict[str, Any],
    exit_config: dict[str, Any],
    indicators: list[BaseIndicator] | None = None,
) -> tuple[bool, list[str], int, float, str | None]:
    """Mengecek aturan keluar posisi (mana yang terjadi duluan):

    1. Harga kembali ke rata-rata 21 hari: Close >= SMA 21 -> reason_code = "TP"
    2. Stop loss -7%: Close <= harga_sinyal * (1 - 0.07) -> reason_code = "SL -7%"
    3. Maksimal 10 hari bursa: hari_berjalan >= 10 -> reason_code = "10 hari"

    Returns:
        (harus_exit, daftar_alasan, hari_berjalan, close_terakhir, exit_code)
    """
    if df is None or df.empty or "Close" not in df.columns:
        return False, [], int(signal.get("hari_berjalan", 0)), 0.0, None

    closes = df["Close"].dropna()
    if closes.empty:
        return False, [], int(signal.get("hari_berjalan", 0)), 0.0, None

    last_close = float(closes.iloc[-1])
    signal_date = pd.Timestamp(signal["tanggal_sinyal"]).normalize()

    idx_normalized = pd.DatetimeIndex(closes.index).tz_localize(None).normalize()
    hari_berjalan = int((idx_normalized > signal_date).sum())

    ma_period = int(exit_config.get("ma_period", 21))
    max_holding_days = int(exit_config.get("max_holding_days", 10))
    stop_loss_pct = float(exit_config.get("stop_loss_pct", 0.07))
    entry_price = float(signal["harga_sinyal"])
    sl_price = entry_price * (1.0 - stop_loss_pct)

    reasons: list[str] = []
    exit_code: str | None = None

    # 1. Harga kembali ke rata-rata 21 hari (Close >= SMA 21)
    if len(closes) >= ma_period:
        sma_val = closes.rolling(window=ma_period).mean().iloc[-1]
        if not pd.isna(sma_val) and last_close >= float(sma_val):
            exit_code = "TP"
            reasons.append(f"Kembali ke SMA {ma_period} ({float(sma_val):,.2f})")

    # 2. Stop loss -7%
    if exit_code is None and entry_price > 0 and last_close <= sl_price:
        exit_code = f"SL -{stop_loss_pct * 100:.0f}%"
        reasons.append(
            f"Stop Loss -{stop_loss_pct * 100:.0f}% (Close <= {sl_price:,.2f})"
        )

    # 3. Maksimal 10 hari bursa
    if exit_code is None and hari_berjalan >= max_holding_days:
        exit_code = "10 hari"
        reasons.append(f"Batas waktu {hari_berjalan} hari bursa (maks {max_holding_days})")

    # Cek exit opsional dari indikator jika belum exit
    if exit_code is None and indicators:
        for ind in indicators:
            ind_exit, ind_reasons = ind.check_exit(df, signal)
            if ind_exit and ind_reasons:
                exit_code = ind.name
                reasons.extend(ind_reasons)

    return exit_code is not None, reasons, hari_berjalan, last_close, exit_code
