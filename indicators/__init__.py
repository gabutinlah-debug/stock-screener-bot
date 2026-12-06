"""Registry indikator, evaluator kombinasi AND/OR, dan aturan exit global."""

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


def evaluate_entry(
    df: pd.DataFrame,
    indicators: list[BaseIndicator],
    combine_mode: str = "AND",
) -> tuple[bool, list[str], dict[str, dict[str, Any]]]:
    """Menilai seluruh indikator aktif dengan mode AND atau OR.

    Returns:
        (apakah_entry, daftar_nama_indikator_pemicu, detail_per_indikator)
    """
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
) -> tuple[bool, list[str], int, float]:
    """Mengecek semua aturan exit global (dan exit opsional indikator) sekaligus.

    Aturan exit global:
    1. Close >= SMA(ma_period) (default SMA 21)
    2. Sudah `max_holding_days` (default 10) hari bursa setelah `tanggal_sinyal`
       (dihitung dari jumlah bar trading di `df` setelah `tanggal_sinyal`)
    3. Close <= harga_sinyal * (1 - stop_loss_pct) (default -7%)

    Returns:
        (harus_exit, daftar_semua_alasan, hari_berjalan, close_terakhir)
    """
    if df is None or df.empty or "Close" not in df.columns:
        return False, [], int(signal.get("hari_berjalan", 0)), 0.0

    closes = df["Close"].dropna()
    if closes.empty:
        return False, [], int(signal.get("hari_berjalan", 0)), 0.0

    last_close = float(closes.iloc[-1])
    signal_date = pd.Timestamp(signal["tanggal_sinyal"]).normalize()

    # Hitung strictly dari jumlah bar data trading setelah tanggal sinyal di df
    idx_normalized = pd.DatetimeIndex(closes.index).tz_localize(None).normalize()
    hari_berjalan = int((idx_normalized > signal_date).sum())

    ma_period = int(exit_config.get("ma_period", 21))
    max_holding_days = int(exit_config.get("max_holding_days", 10))
    stop_loss_pct = float(exit_config.get("stop_loss_pct", 0.07))
    entry_price = float(signal["harga_sinyal"])

    reasons: list[str] = []

    # 1. Close >= SMA 21 (atau ma_period di config)
    if len(closes) >= ma_period:
        sma_val = closes.rolling(window=ma_period).mean().iloc[-1]
        if not pd.isna(sma_val) and last_close >= float(sma_val):
            reasons.append(f"Close >= SMA {ma_period} ({float(sma_val):,.2f})")

    # 2. Batas hari bursa (default 10 hari bursa)
    if hari_berjalan >= max_holding_days:
        reasons.append(f"Mencapai {hari_berjalan} hari bursa (maks {max_holding_days})")

    # 3. Stop loss (default -7% dari harga_sinyal)
    sl_price = entry_price * (1.0 - stop_loss_pct)
    if entry_price > 0 and last_close <= sl_price:
        reasons.append(
            f"Stop Loss -{stop_loss_pct * 100:.1f}% (Close <= {sl_price:,.2f})"
        )

    # 4. Cek exit opsional dari masing-masing indikator aktif
    if indicators:
        for ind in indicators:
            ind_exit, ind_reasons = ind.check_exit(df, signal)
            if ind_exit and ind_reasons:
                for reason in ind_reasons:
                    if reason not in reasons:
                        reasons.append(reason)

    return len(reasons) > 0, reasons, hari_berjalan, last_close
