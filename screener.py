"""Bot screener saham harian IDX dan US (mendukung cache SQLite lokal & aturan TP/SL/R:R/Skor)."""

import argparse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
import yaml

from cache_manager import (
    detect_market_reference_dates,
    load_market_from_cache,
    update_market_cache,
)
from data_fetcher import (
    fetch_multiple_tickers,
    load_universe,
    passes_liquidity_filter,
)
from indicators import (
    check_global_exit,
    compute_signal_score,
    evaluate_entry,
    load_enabled_indicators,
)
from indicators.rsi_oversold import RSIOversoldIndicator
from indicators.volume_spike import VolumeSpikeIndicator
from notifier import format_screener_report, send_telegram_message
from storage import append_closed_signals, load_signals, save_signals


def load_config(config_path: str) -> dict[str, Any]:
    path = Path(config_path)
    if not path.exists():
        raise FileNotFoundError(f"File konfigurasi tidak ditemukan: {config_path}")
    with path.open("r", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def _resolve_path(base_dir: Path, target: str) -> str:
    p = Path(target)
    return str(p if p.is_absolute() else (base_dir / p).resolve())


def _compute_streaks(closes: pd.Series) -> tuple[int, int]:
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
    return down_streak, up_streak


def run_market_screener(
    market_key: str,
    config: dict[str, Any],
    base_dir: Path,
    active_signals: dict[str, dict[str, Any]],
    closed_records: list[dict[str, Any]],
    dry_run: bool = False,
    min_price: float = 0.0,
    max_price: float = 0.0,
    from_cache: bool = False,
    liquidity_only_override: bool | None = None,
) -> None:
    markets_cfg = config.get("markets", {}) or {}
    market_cfg = markets_cfg.get(market_key)
    if not market_cfg or not market_cfg.get("enabled", False):
        print(f"[{market_key.upper()}] Pasar dinonaktifkan di config.yaml. Dilewati.")
        return

    universe_path = _resolve_path(
        base_dir, market_cfg.get("universe_file", f"{market_key}.txt")
    )
    universe = load_universe(universe_path)
    min_avg_daily_value = float(market_cfg.get("min_avg_daily_value", 0))
    liquidity_lookback = int(market_cfg.get("liquidity_lookback", 20))
    currency = str(market_cfg.get("currency", ""))

    data_cfg = config.get("data") or {}
    data_period = str(data_cfg.get("period", "2y"))
    min_trading_days = int(data_cfg.get("min_trading_days", 252))
    cache_db = _resolve_path(base_dir, data_cfg.get("cache_db", "cache/market_cache.sqlite"))

    liquidity_only = (
        liquidity_only_override
        if liquidity_only_override is not None
        else bool(market_cfg.get("liquidity_filter_enabled", False))
    )
    ma_cfg = (config.get("indicators") or {}).get("ma_pullback") or {}
    streak_dir = str(ma_cfg.get("streak_direction", "down")).lower()
    min_streak = int(ma_cfg.get("min_down_streak", 1))
    display_cfg = config.get("display") or {}
    many_signals_threshold = int(display_cfg.get("many_signals_warning_threshold", 15))
    require_below_sma21 = bool(ma_cfg.get("require_below_sma21", True))
    stop_loss_pct = float((config.get("exit_rules") or {}).get("stop_loss_pct", 0.07))

    combine_mode = str(config.get("combine_mode", "AND")).upper()
    indicators = load_enabled_indicators(config)
    enabled_names = [ind.name for ind in indicators]
    exit_rules = config.get("exit_rules", {}) or {}

    if not indicators:
        raise RuntimeError(
            "Tidak ada indikator yang berstatus enabled: true di config.yaml."
        )

    ind_cfg = config.get("indicators") or {}
    rsi_helper = RSIOversoldIndicator(ind_cfg.get("rsi_oversold") or {})
    vol_helper = VolumeSpikeIndicator(ind_cfg.get("volume_spike") or {})

    active_market_tickers = [
        t for t, sig in active_signals.items() if sig.get("market") == market_key
    ]
    all_tickers = list(dict.fromkeys(universe + active_market_tickers))

    failed_tickers: list[str] = []
    if from_cache and Path(cache_db).exists():
        print(f"[{market_key.upper()}] Membaca {len(all_tickers)} saham dari cache SQLite...")
        data_map = load_market_from_cache(cache_db, all_tickers)
        failed_tickers = [t for t in all_tickers if t not in data_map]
    else:
        print(
            f"[{market_key.upper()}] Mengunduh/update cache {len(all_tickers)} saham (period={data_period})..."
        )
        try:
            data_map, failed_tickers = update_market_cache(
                db_path=cache_db,
                tickers=all_tickers,
                period=data_period,
                min_trading_days=min_trading_days,
            )
        except Exception:
            data_map, failed_tickers = fetch_multiple_tickers(all_tickers, period=data_period)

    ref_dates = detect_market_reference_dates(data_map, lookback=20)
    ref_date_set = set(ref_dates)
    run_date = (
        ref_dates[-1]
        if ref_dates
        else datetime.now(timezone.utc).strftime("%Y-%m-%d")
    )

    exits: list[dict[str, Any]] = []
    new_buys: list[dict[str, Any]] = []
    active_positions_report: list[dict[str, Any]] = []

    # 1. Cek urutan keluar posisi (TP -> SL -> 10 hari) untuk semua sinyal aktif pasar ini
    for ticker in active_market_tickers:
        signal = active_signals.get(ticker)
        if not signal:
            continue

        df = data_map.get(ticker)
        entry_price = float(signal["harga_sinyal"])

        if df is None or df.empty:
            active_positions_report.append(
                {
                    "ticker": ticker,
                    "tanggal_sinyal": signal["tanggal_sinyal"],
                    "harga_sinyal": entry_price,
                    "current_close": entry_price,
                    "hari_berjalan": int(signal.get("hari_berjalan", 0)),
                    "floating_pnl_pct": 0.0,
                }
            )
            continue

        try:
            should_exit, reasons, hari_berjalan, last_close, exit_code = check_global_exit(
                df=df,
                signal=signal,
                exit_config=exit_rules,
                indicators=indicators,
            )
        except Exception:
            continue

        ret_pct = (
            ((last_close - entry_price) / entry_price) * 100.0
            if entry_price > 0
            else 0.0
        )

        if should_exit:
            exit_record = {
                "ticker": ticker,
                "market": market_key,
                "tanggal_sinyal": signal["tanggal_sinyal"],
                "tanggal_keluar": run_date,
                "harga_sinyal": entry_price,
                "exit_close": round(last_close, 4),
                "return_pct": round(ret_pct, 2),
                "hari_berjalan": hari_berjalan,
                "exit_code": exit_code,
                "reasons": reasons,
            }
            exits.append(exit_record)
            closed_records.append(exit_record)
            del active_signals[ticker]
        else:
            signal["hari_berjalan"] = hari_berjalan
            active_positions_report.append(
                {
                    "ticker": ticker,
                    "tanggal_sinyal": signal["tanggal_sinyal"],
                    "harga_sinyal": entry_price,
                    "current_close": last_close,
                    "hari_berjalan": hari_berjalan,
                    "floating_pnl_pct": ret_pct,
                }
            )

    # 2. Pindai universe untuk sinyal BELI baru
    liquid_count = 0
    for ticker in universe:
        df = data_map.get(ticker)
        if df is None or df.empty or "Close" not in df.columns:
            continue

        try:
            closes_clean = df["Close"].dropna()
            # Tahap 1 #10: saham dengan data < 252 hari tidak ikut dipindai
            if len(closes_clean) < min_trading_days:
                continue

            is_liquid = passes_liquidity_filter(df, min_avg_daily_value, liquidity_lookback)
            if is_liquid:
                liquid_count += 1
            if liquidity_only and not is_liquid:
                continue

            if ticker in active_signals:
                continue

            last_close = float(closes_clean.iloc[-1])
            if min_price > 0 and last_close <= min_price:
                continue
            if max_price > 0 and last_close > max_price:
                continue

            triggered, triggered_names, details = evaluate_entry(
                df=df,
                indicators=indicators,
                combine_mode=combine_mode,
            )
            if not triggered:
                continue

            down_streak, up_streak = _compute_streaks(closes_clean)
            # Jika ma_pullback dimatikan tapi streak_direction tetap disetel (down/up), terapkan filter streak
            if "ma_pullback" not in enabled_names and streak_dir != "off" and min_streak > 0:
                if streak_dir == "up" and up_streak < min_streak:
                    continue
                if streak_dir == "down" and down_streak < min_streak:
                    continue

            sma21_val = closes_clean.rolling(21).mean().iloc[-1]
            if pd.isna(sma21_val) or float(sma21_val) <= 0:
                continue
            sma21 = float(sma21_val)

            # Wajib Close < SMA21 saat ma_pullback aktif agar target kembali ke rata-rata 21 hari selalu di atas harga
            if "ma_pullback" in enabled_names and require_below_sma21 and last_close >= sma21:
                continue

            tp_price = round(sma21, 4)
            sl_price = round(last_close * (1.0 - stop_loss_pct), 4)
            tp_pct = round(((sma21 - last_close) / last_close) * 100.0, 2)

            signal_date = pd.Timestamp(closes_clean.index[-1]).strftime("%Y-%m-%d")
            recent_dates = {
                pd.Timestamp(d).strftime("%Y-%m-%d") for d in closes_clean.index[-25:]
            }
            has_gap = (
                len(ref_date_set - recent_dates) >= 2 if ref_date_set else False
            ) or (bool(ref_dates) and signal_date < run_date)

            dist_sma21_pct = ((last_close - sma21) / sma21) * 100.0

            _, rsi_info = rsi_helper.check_entry(df)
            _, vol_info = vol_helper.check_entry(df)
            score_streak = up_streak if streak_dir == "up" else (max(down_streak, up_streak) if streak_dir == "off" else down_streak)
            score = compute_signal_score(
                dist_sma21_pct=dist_sma21_pct,
                rsi14=rsi_info.get("rsi"),
                vol_ratio=vol_info.get("ratio"),
                down_streak=score_streak,
            )

            signal_record = {
                "ticker": ticker,
                "market": market_key,
                "tanggal_sinyal": signal_date,
                "harga_sinyal": round(last_close, 4),
                "tp_price": tp_price,
                "sl_price": sl_price,
                "tp_pct": tp_pct,
                "score": score,
                "hari_berjalan": 0,
                "streak_saat_sinyal": down_streak,
                "up_streak": up_streak,
                "indikator_pemicu": triggered_names,
                "has_gap": has_gap,
            }
            active_signals[ticker] = signal_record
            new_buys.append(signal_record)
            active_positions_report.append(
                {
                    "ticker": ticker,
                    "tanggal_sinyal": signal_date,
                    "harga_sinyal": last_close,
                    "current_close": last_close,
                    "hari_berjalan": 0,
                    "floating_pnl_pct": 0.0,
                }
            )
        except Exception:
            # Error satu saham tidak menggagalkan scan saham lainnya
            continue

    # Tahap 1 #8: Urutkan sinyal beli dari skor tertinggi
    new_buys.sort(key=lambda x: float(x.get("score", 0.0)), reverse=True)

    report = format_screener_report(
        market_label=market_key,
        run_date=run_date,
        currency=currency,
        enabled_indicators=enabled_names,
        combine_mode=combine_mode,
        new_buys=new_buys,
        exits=exits,
        active_positions=active_positions_report,
        failed_tickers=failed_tickers,
        scanned_count=len(universe),
        liquid_count=liquid_count,
        min_price=min_price,
        max_price=max_price,
        many_signals_threshold=many_signals_threshold,
    )

    if dry_run:
        print("\n" + "=" * 60)
        print("[DRY-RUN] Pesan Telegram yang akan dikirim:")
        print("=" * 60)
        print(report)
        print("=" * 60 + "\n")
    else:
        send_telegram_message(report, parse_mode="HTML")
        print(f"[{market_key.upper()}] Laporan Telegram berhasil dikirim.")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Screener Saham IDX & US dengan Notifikasi Telegram"
    )
    parser.add_argument(
        "--market",
        choices=["idx", "us", "all"],
        default="all",
        help="Pasar yang akan dipindai (idx, us, atau all).",
    )
    parser.add_argument("--config", default="config.yaml", help="Path ke config.yaml.")
    parser.add_argument(
        "--signals-file",
        default="active_signals.json",
        help="Path ke file active_signals.json.",
    )
    parser.add_argument(
        "--closed-file",
        default="closed_signals.json",
        help="Path ke file riwayat closed_signals.json.",
    )
    parser.add_argument(
        "--indicators",
        default=None,
        help="Override daftar indikator aktif dipisahkan koma.",
    )
    parser.add_argument(
        "--combine-mode",
        choices=["AND", "OR", "and", "or"],
        default=None,
        help="Override combine_mode (AND atau OR).",
    )
    parser.add_argument(
        "--min-down-streak",
        type=int,
        default=None,
        help="Override min_down_streak untuk ma_pullback.",
    )
    parser.add_argument(
        "--streak-direction",
        choices=["down", "up", "off"],
        default=None,
        help="Arah streak H-n: down (turun), up (naik), atau off (nonaktif).",
    )
    parser.add_argument(
        "--liquidity-only",
        action="store_true",
        help="Hanya tampilkan saham likuid (override config).",
    )
    parser.add_argument(
        "--min-price",
        type=float,
        default=0.0,
        help="Filter harga Close di atas batas ini (misal 100, 500).",
    )
    parser.add_argument(
        "--max-price",
        type=float,
        default=0.0,
        help="Filter harga Close maksimal sampai batas ini (0 = semua harga).",
    )
    parser.add_argument(
        "--from-cache",
        action="store_true",
        help="Baca langsung dari cache SQLite lokal tanpa mengunduh ulang dari Yahoo Finance.",
    )
    parser.add_argument(
        "--no-save",
        action="store_true",
        help="Jangan ubah active_signals.json atau closed_signals.json.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Tampilkan pesan di terminal tanpa mengirim ke Telegram.",
    )
    args = parser.parse_args()

    config_path = Path(args.config).resolve()
    base_dir = config_path.parent
    config = load_config(str(config_path))

    if args.indicators:
        selected = {
            item.strip() for item in args.indicators.split(",") if item.strip()
        }
        indicators_cfg = config.get("indicators", {}) or {}
        for key, params in indicators_cfg.items():
            if isinstance(params, dict):
                params["enabled"] = key in selected

    if args.combine_mode:
        config["combine_mode"] = args.combine_mode.upper()

    if args.min_down_streak is not None and args.min_down_streak >= 0:
        ma_cfg = (config.get("indicators") or {}).get("ma_pullback")
        if isinstance(ma_cfg, dict):
            ma_cfg["min_down_streak"] = args.min_down_streak

    if args.streak_direction:
        ma_cfg = (config.get("indicators") or {}).get("ma_pullback")
        if isinstance(ma_cfg, dict):
            ma_cfg["streak_direction"] = args.streak_direction

    signals_path = _resolve_path(base_dir, args.signals_file)
    closed_path = _resolve_path(base_dir, args.closed_file)
    active_signals = load_signals(signals_path)
    closed_records: list[dict[str, Any]] = []

    target_markets = ["idx", "us"] if args.market == "all" else [args.market]
    for market_key in target_markets:
        run_market_screener(
            market_key=market_key,
            config=config,
            base_dir=base_dir,
            active_signals=active_signals,
            closed_records=closed_records,
            dry_run=args.dry_run,
            min_price=float(args.min_price or 0.0),
            max_price=float(args.max_price or 0.0),
            from_cache=args.from_cache,
            liquidity_only_override=True if args.liquidity_only else None,
        )

    if not args.dry_run and not args.no_save:
        save_signals(active_signals, signals_path)
        append_closed_signals(closed_records, closed_path)
        print(f"Status sinyal tersimpan di {signals_path}")
    else:
        print("active_signals.json tidak diubah (--dry-run atau --no-save).")


if __name__ == "__main__":
    main()
