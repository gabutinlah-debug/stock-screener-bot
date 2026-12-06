"""Bot screener saham harian IDX dan US dengan notifikasi Telegram."""

import argparse
from datetime import datetime
from pathlib import Path
from typing import Any

import pandas as pd
import yaml

from data_fetcher import (
    fetch_multiple_tickers,
    load_universe,
    passes_liquidity_filter,
)
from indicators import check_global_exit, evaluate_entry, load_enabled_indicators
from notifier import format_screener_report, send_telegram_message
from storage import load_signals, save_signals


def load_config(config_path: str) -> dict[str, Any]:
    path = Path(config_path)
    if not path.exists():
        raise FileNotFoundError(f"File konfigurasi tidak ditemukan: {config_path}")
    with path.open("r", encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    return data


def _resolve_path(base_dir: Path, target: str) -> str:
    p = Path(target)
    if p.is_absolute():
        return str(p)
    return str((base_dir / p).resolve())


def _compute_down_streak(closes: pd.Series) -> int:
    streak = 0
    for idx in range(len(closes) - 1, 0, -1):
        if float(closes.iloc[idx]) < float(closes.iloc[idx - 1]):
            streak += 1
        else:
            break
    return streak


def run_market_screener(
    market_key: str,
    config: dict[str, Any],
    base_dir: Path,
    active_signals: dict[str, dict[str, Any]],
    dry_run: bool = False,
    max_price: float = 0.0,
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
    data_period = str((config.get("data") or {}).get("period", "2y"))

    combine_mode = str(config.get("combine_mode", "AND")).upper()
    indicators = load_enabled_indicators(config)
    enabled_names = [ind.name for ind in indicators]
    exit_rules = config.get("exit_rules", {}) or {}

    if not indicators:
        raise RuntimeError(
            "Tidak ada indikator yang berstatus enabled: true di config.yaml."
        )

    # Sertakan ticker sinyal aktif untuk pasar ini meski tidak ada di file universe
    active_market_tickers = [
        t for t, sig in active_signals.items() if sig.get("market") == market_key
    ]
    all_tickers = list(dict.fromkeys(universe + active_market_tickers))

    print(
        f"[{market_key.upper()}] Mengunduh data {len(all_tickers)} saham (period={data_period})..."
    )

    data_map, failed_tickers = fetch_multiple_tickers(all_tickers, period=data_period)
    latest_dates: list[pd.Timestamp] = [
        pd.Timestamp(df.index[-1]) for df in data_map.values() if not df.empty
    ]

    run_date = (
        max(latest_dates).strftime("%Y-%m-%d")
        if latest_dates
        else datetime.utcnow().strftime("%Y-%m-%d")
    )

    exits: list[dict[str, Any]] = []
    new_buys: list[dict[str, Any]] = []
    active_positions_report: list[dict[str, Any]] = []

    # 1. Cek exit & update hari_berjalan untuk semua sinyal aktif pasar ini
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

        should_exit, reasons, hari_berjalan, last_close = check_global_exit(
            df=df,
            signal=signal,
            exit_config=exit_rules,
            indicators=indicators,
        )
        ret_pct = ((last_close - entry_price) / entry_price) * 100.0 if entry_price > 0 else 0.0

        if should_exit:
            exits.append(
                {
                    "ticker": ticker,
                    "tanggal_sinyal": signal["tanggal_sinyal"],
                    "harga_sinyal": entry_price,
                    "exit_close": last_close,
                    "return_pct": ret_pct,
                    "hari_berjalan": hari_berjalan,
                    "reasons": reasons,
                }
            )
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

    # 2. Pindai universe untuk mencari sinyal BELI baru (skip ticker yang masih aktif)
    liquid_count = 0
    for ticker in universe:
        df = data_map.get(ticker)
        if df is None or df.empty:
            continue

        if not passes_liquidity_filter(df, min_avg_daily_value, liquidity_lookback):
            continue
        liquid_count += 1

        # Jangan kirim ulang sinyal beli jika ticker masih berstatus aktif
        if ticker in active_signals:
            continue

        # Filter batas harga maksimal jika disetel (misal < 100, < 500, < 1000)
        if max_price > 0 and float(df["Close"].iloc[-1]) >= max_price:
            continue

        triggered, triggered_names, details = evaluate_entry(
            df=df,
            indicators=indicators,
            combine_mode=combine_mode,
        )
        if not triggered:
            continue

        last_close = float(df["Close"].iloc[-1])
        signal_date = pd.Timestamp(df.index[-1]).strftime("%Y-%m-%d")

        ma_detail = details.get("ma_pullback", {})
        if "down_streak" in ma_detail:
            streak = int(ma_detail["down_streak"])
        else:
            streak = _compute_down_streak(df["Close"].dropna())

        # Pastikan info rata-rata (1mgg/1bln/3bln/1thn) selalu tersedia untuk laporan Telegram
        closes_clean = df["Close"].dropna()
        if not ma_detail or "ma_values" not in ma_detail:
            ma_values: dict[int, float] = {}
            ma_above_count = 0
            for period in (5, 21, 63, 252):
                if len(closes_clean) >= period:
                    val = closes_clean.rolling(period).mean().iloc[-1]
                    if not pd.isna(val):
                        fval = float(val)
                        ma_values[period] = fval
                        if last_close < fval:
                            ma_above_count += 1
            sma21 = ma_values.get(21)
            dist_pct = (
                ((last_close - sma21) / sma21) * 100.0
                if sma21 and sma21 > 0
                else None
            )
            ma_detail = {
                "ma_above_count": ma_above_count,
                "ma_total": len(ma_values) if ma_values else 4,
                "dist_sma21_pct": dist_pct,
                "ma_values": ma_values,
            }

        signal_record = {
            "ticker": ticker,
            "market": market_key,
            "tanggal_sinyal": signal_date,
            "harga_sinyal": round(last_close, 4),
            "hari_berjalan": 0,
            "streak_saat_sinyal": streak,
            "indikator_pemicu": triggered_names,
        }
        active_signals[ticker] = signal_record

        new_buys.append(
            {
                **signal_record,
                "ma_detail": ma_detail,
            }
        )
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
        max_price=max_price,
    )

    if dry_run:
        print("\n" + "=" * 60)
        print("[DRY-RUN] Pesan Telegram yang akan dikirim:")
        print("=" * 60)
        print(report)
        print("=" * 60 + "\n")
    else:
        send_telegram_message(report)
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
    parser.add_argument(
        "--config",
        default="config.yaml",
        help="Path ke file config.yaml.",
    )
    parser.add_argument(
        "--signals-file",
        default="active_signals.json",
        help="Path ke file active_signals.json.",
    )
    parser.add_argument(
        "--indicators",
        default=None,
        help="Override daftar indikator aktif dipisahkan koma (misal: ma_pullback,rsi_oversold).",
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
        help="Override min_down_streak untuk ma_pullback (1, 2, 3, ...).",
    )
    parser.add_argument(
        "--max-price",
        type=float,
        default=0.0,
        help="Filter harga Close di bawah batas ini (0 = semua harga, misal 100, 500, 1000).",
    )
    parser.add_argument(
        "--no-save",
        action="store_true",
        help="Kirim laporan Telegram tetapi jangan ubah active_signals.json (untuk scan interaktif).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Tampilkan pesan di terminal tanpa mengirim ke Telegram dan tanpa mengubah active_signals.json.",
    )
    args = parser.parse_args()

    config_path = Path(args.config).resolve()
    base_dir = config_path.parent
    config = load_config(str(config_path))

    # Terapkan override dari CLI jika diberikan (misalnya dari bot interaktif)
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

    if args.min_down_streak is not None and args.min_down_streak >= 1:
        ma_cfg = (config.get("indicators") or {}).get("ma_pullback")
        if isinstance(ma_cfg, dict):
            ma_cfg["min_down_streak"] = args.min_down_streak

    signals_path = _resolve_path(base_dir, args.signals_file)
    active_signals = load_signals(signals_path)

    target_markets = ["idx", "us"] if args.market == "all" else [args.market]
    for market_key in target_markets:
        run_market_screener(
            market_key=market_key,
            config=config,
            base_dir=base_dir,
            active_signals=active_signals,
            dry_run=args.dry_run,
            max_price=float(args.max_price or 0.0),
        )

    if not args.dry_run and not args.no_save:
        save_signals(active_signals, signals_path)
        print(f"Status sinyal tersimpan di {signals_path}")
    else:
        print("active_signals.json tidak diubah (--dry-run atau --no-save).")


if __name__ == "__main__":
    main()
