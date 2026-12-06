"""Registry indikator, evaluator kombinasi AND/OR, perhitungan TP/SL/R:R/Skor, dan aturan exit global."""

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


def compute_atr(df: pd.DataFrame, period: int = 14) -> float | None:
    """Menghitung Wilder's ATR(period) dari kolom High, Low, Close."""
    if df is None or df.empty:
        return None
    for col in ("High", "Low", "Close"):
        if col not in df.columns:
            return None
    sub = df[["High", "Low", "Close"]].dropna()
    if len(sub) < period + 1:
        return None

    prev_close = sub["Close"].shift(1)
    tr = pd.concat(
        [
            sub["High"] - sub["Low"],
            (sub["High"] - prev_close).abs(),
            (sub["Low"] - prev_close).abs(),
        ],
        axis=1,
    ).max(axis=1)

    atr_series = tr.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    val = atr_series.iloc[-1]
    if pd.isna(val) or float(val) <= 0:
        return None
    return float(val)


def compute_trade_metrics(
    close: float,
    sma21: float,
    atr14: float | None,
    total_fee_pct: float = 0.004,
    atr_sl_multiplier: float = 2.0,
) -> dict[str, Any]:
    """Menghitung TP (=SMA21), potensi untung bersih (%), SL (=Close - 2*ATR14), dan R:R."""
    tp = float(sma21)
    gross_tp_pct = ((tp - close) / close) * 100.0 if close > 0 else 0.0
    net_tp_pct = gross_tp_pct - (total_fee_pct * 100.0)

    if atr14 is not None and atr14 > 0:
        sl = max(0.01, close - (atr_sl_multiplier * atr14))
    else:
        sl = max(0.01, close * 0.93)

    risk = close - sl
    reward = tp - close
    rr = (reward / risk) if (risk > 0 and reward > 0) else 0.0

    return {
        "tp_price": round(tp, 4),
        "sl_price": round(sl, 4),
        "atr14": round(atr14, 4) if atr14 is not None else None,
        "gross_tp_pct": round(gross_tp_pct, 2),
        "net_tp_pct": round(net_tp_pct, 2),
        "rr": round(rr, 2),
    }


def passes_signal_filters(
    close: float,
    sma21: float,
    metrics: dict[str, Any],
    filter_cfg: dict[str, Any] | None = None,
) -> bool:
    """Filter kualitas sinyal: Close < SMA21, potensi untung bersih 3-15%, R:R >= 1,5."""
    # Syarat wajib Tahap 1 #1: Close harus di bawah SMA 21
    if close <= 0 or sma21 <= 0 or close >= sma21:
        return False

    cfg = filter_cfg or {}
    if not cfg.get("enabled", True):
        return True

    min_net = float(cfg.get("min_net_profit_pct", 3.0))
    max_net = float(cfg.get("max_net_profit_pct", 15.0))
    min_rr = float(cfg.get("min_rr", 1.5))

    net_tp_pct = float(metrics.get("net_tp_pct", 0.0))
    rr = float(metrics.get("rr", 0.0))

    if net_tp_pct < min_net or net_tp_pct > max_net:
        return False
    if rr < min_rr:
        return False
    return True


def compute_signal_score(
    dist_sma21_pct: float,
    rsi14: float | None,
    vol_ratio: float | None,
    down_streak: int,
) -> float:
    """Skor untuk MENGURUTKAN sinyal (bukan menentukan lolos).

    Makin tinggi jika:
    - Jarak di bawah SMA21 makin jauh (dist_sma21_pct makin negatif)
    - RSI(14) makin rendah
    - Volume spike (vol_ratio) makin besar
    - Jumlah hari turun beruntun (down_streak) makin panjang
    """
    score = 0.0
    # Jarak di bawah SMA21 (misal -10% -> +20 poin, cap di 15%)
    below_pct = max(0.0, -float(dist_sma21_pct))
    score += min(below_pct, 15.0) * 2.0

    # RSI rendah (misal RSI 25 -> (50 - 25) * 0.8 = +20 poin)
    if rsi14 is not None:
        score += max(0.0, 50.0 - float(rsi14)) * 0.8

    # Volume spike (misal 2.0x -> (2.0 - 1.0) * 10 = +10 poin, cap di 3x)
    if vol_ratio is not None and vol_ratio > 1.0:
        score += min(float(vol_ratio) - 1.0, 2.0) * 10.0

    # Jumlah hari turun (cap di 5 hari -> maks +15 poin)
    score += min(max(int(down_streak), 0), 5) * 3.0
    return round(score, 2)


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
) -> tuple[bool, list[str], int, float, str | None]:
    """Mengecek urutan keluar posisi harian (mana yang terjadi duluan):

    1. TP tercapai: Close >= SMA 21 -> reason_code = "TP" (untung)
    2. SL tersentuh: Close <= sl_price (Close - 2*ATR14 saat sinyal) -> reason_code = "SL" (rugi)
    3. 10 hari tanpa TP/SL: hari_berjalan >= 10 -> reason_code = "10 hari"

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

    # Gunakan sl_price berbasis ATR yang tersimpan saat sinyal; fallback ke % SL jika sinyal lama
    saved_sl = signal.get("sl_price")
    if saved_sl is not None and float(saved_sl) > 0:
        sl_price = float(saved_sl)
    else:
        sl_price = entry_price * (1.0 - stop_loss_pct)

    reasons: list[str] = []
    exit_code: str | None = None

    # 1. Prioritas 1: TP tercapai (Close >= SMA 21)
    if len(closes) >= ma_period:
        sma_val = closes.rolling(window=ma_period).mean().iloc[-1]
        if not pd.isna(sma_val) and last_close >= float(sma_val):
            exit_code = "TP"
            reasons.append(f"TP tercapai: Close >= SMA {ma_period} ({float(sma_val):,.2f})")

    # 2. Prioritas 2: SL tersentuh (Close <= SL berbasis 2*ATR14)
    if exit_code is None and sl_price > 0 and last_close <= sl_price:
        exit_code = "SL"
        reasons.append(f"SL tersentuh (Close <= {sl_price:,.2f})")

    # 3. Prioritas 3: 10 hari bursa tanpa TP/SL -> jual di Close hari ke-10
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
