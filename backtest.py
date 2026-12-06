"""Modul backtest menggunakan class indikator dan aturan exit yang sama dengan screener."""

import argparse
import copy
from pathlib import Path
from typing import Any

import pandas as pd
import yaml

from data_fetcher import (
    fetch_multiple_tickers,
    load_universe,
    passes_liquidity_filter,
)
from indicators import (
    check_global_exit,
    compute_atr,
    compute_trade_metrics,
    evaluate_entry,
    load_enabled_indicators,
    passes_signal_filters,
)


def load_config(config_path: str) -> dict[str, Any]:
    with Path(config_path).open("r", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def _resolve_path(base_dir: Path, target: str) -> str:
    p = Path(target)
    if p.is_absolute():
        return str(p)
    return str((base_dir / p).resolve())


def _simulate_ticker(
    ticker: str,
    df: pd.DataFrame,
    config: dict[str, Any],
    market_key: str,
    indicators: list[Any],
) -> list[dict[str, Any]]:
    """Simulasi ketat tanpa look-ahead bias pada satu saham."""
    market_cfg = (config.get("markets") or {}).get(market_key, {})
    min_avg_daily_value = float(market_cfg.get("min_avg_daily_value", 0))
    liquidity_lookback = int(market_cfg.get("liquidity_lookback", 20))
    combine_mode = str(config.get("combine_mode", "AND")).upper()
    exit_rules = config.get("exit_rules", {}) or {}

    bt_cfg = config.get("backtest", {}) or {}
    execution_mode = str(bt_cfg.get("execution_price", "next_open")).lower()
    fees_cfg = ((bt_cfg.get("fees") or {}).get(market_key)) or {}
    buy_fee = float(fees_cfg.get("buy", 0.0))
    sell_fee = float(fees_cfg.get("sell", 0.0))

    # Tentukan warmup minimal agar SMA terpanjang terisi
    ma_periods = (
        (config.get("indicators") or {}).get("ma_pullback", {}).get("ma_periods", [252])
    )
    warmup = max(max(ma_periods) if ma_periods else 252, liquidity_lookback)

    if len(df) <= warmup + 2:
        return []

    trades: list[dict[str, Any]] = []
    active_signal: dict[str, Any] | None = None
    entry_bar_idx: int = -1

    for i in range(warmup, len(df)):
        # Window hanya berisi bar historis sampai indeks i (anti look-ahead bias)
        window_df = df.iloc[max(0, i - 260) : i + 1]
        current_date = pd.Timestamp(df.index[i])

        if active_signal is not None:
            # Jangan cek exit pada bar sebelum posisi benar-benar dieksekusi
            if i < entry_bar_idx:
                continue

            should_exit, reasons, hari_berjalan, exit_close, _ = check_global_exit(
                df=window_df,
                signal=active_signal,
                exit_config=exit_rules,
                indicators=indicators,
            )
            if should_exit and exit_close > 0:
                entry_price = float(active_signal["harga_sinyal"])
                net_entry = entry_price * (1.0 + buy_fee)
                net_exit = exit_close * (1.0 - sell_fee)
                ret = (net_exit / net_entry) - 1.0 if net_entry > 0 else 0.0

                trades.append(
                    {
                        "ticker": ticker,
                        "signal_date": pd.Timestamp(active_signal["signal_date_raw"]),
                        "entry_date": pd.Timestamp(active_signal["tanggal_sinyal"]),
                        "exit_date": current_date,
                        "entry_price": entry_price,
                        "exit_price": exit_close,
                        "return": ret,
                        "holding_days": hari_berjalan,
                        "reasons": reasons,
                    }
                )
                active_signal = None
                entry_bar_idx = -1
            continue

        # Tidak ada posisi aktif -> cek likuiditas & entry
        if not passes_liquidity_filter(window_df, min_avg_daily_value, liquidity_lookback):
            continue

        triggered, triggered_names, _ = evaluate_entry(
            df=window_df,
            indicators=indicators,
            combine_mode=combine_mode,
        )
        if not triggered:
            continue

        sig_close = float(df["Close"].iloc[i])
        sma21_val = window_df["Close"].rolling(21).mean().iloc[-1]
        if pd.isna(sma21_val) or float(sma21_val) <= 0:
            continue
        risk_cfg = config.get("risk_management") or {}
        filter_cfg = config.get("signal_filters") or {}
        atr14 = compute_atr(window_df, period=int(risk_cfg.get("atr_period", 14)))
        metrics = compute_trade_metrics(
            close=sig_close,
            sma21=float(sma21_val),
            atr14=atr14,
            total_fee_pct=buy_fee + sell_fee,
            atr_sl_multiplier=float(risk_cfg.get("atr_sl_multiplier", 2.0)),
        )
        if not passes_signal_filters(sig_close, float(sma21_val), metrics, filter_cfg):
            continue

        if execution_mode == "signal_close":
            exec_idx = i
            exec_price = float(df["Close"].iloc[exec_idx])
        else:
            # Default: eksekusi pada Open hari bursa berikutnya
            exec_idx = i + 1
            if exec_idx >= len(df):
                continue
            exec_price = float(df["Open"].iloc[exec_idx]) if "Open" in df.columns else 0.0

        if pd.isna(exec_price) or exec_price <= 0:
            continue

        exec_date = pd.Timestamp(df.index[exec_idx])
        active_signal = {
            "ticker": ticker,
            "market": market_key,
            "signal_date_raw": current_date.strftime("%Y-%m-%d"),
            "tanggal_sinyal": exec_date.strftime("%Y-%m-%d"),
            "harga_sinyal": exec_price,
            "sl_price": metrics["sl_price"],
            "tp_price": metrics["tp_price"],
            "hari_berjalan": 0,
            "indikator_pemicu": triggered_names,
        }
        entry_bar_idx = exec_idx

    return trades


def _compute_metrics(
    trades: list[dict[str, Any]],
    data_map: dict[str, pd.DataFrame],
    start_date: pd.Timestamp,
    end_date: pd.Timestamp,
    buy_fee: float,
    sell_fee: float,
    max_slots: int = 10,
) -> dict[str, Any]:
    """Menghitung metrik kinerja strategi dan perbandingan Buy & Hold."""
    # Hitung Buy & Hold equal-weight pada periode [start_date, end_date]
    bh_returns: list[float] = []
    for df in data_map.values():
        sub = df[(df.index >= start_date) & (df.index <= end_date)]["Close"].dropna()
        if len(sub) >= 2 and float(sub.iloc[0]) > 0:
            net_in = float(sub.iloc[0]) * (1.0 + buy_fee)
            net_out = float(sub.iloc[-1]) * (1.0 - sell_fee)
            bh_returns.append((net_out / net_in) - 1.0)
    bh_avg_pct = (sum(bh_returns) / len(bh_returns) * 100.0) if bh_returns else 0.0

    if not trades:
        return {
            "trades": 0,
            "win_rate_pct": 0.0,
            "avg_return_pct": 0.0,
            "profit_factor": 0.0,
            "max_drawdown_pct": 0.0,
            "strategy_return_pct": 0.0,
            "buy_hold_return_pct": bh_avg_pct,
        }

    rets = [t["return"] for t in trades]
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r < 0]

    win_rate_pct = (len(wins) / len(rets)) * 100.0
    avg_return_pct = (sum(rets) / len(rets)) * 100.0

    gross_profit = sum(wins)
    gross_loss = abs(sum(losses))
    if gross_loss > 0:
        profit_factor = gross_profit / gross_loss
    elif gross_profit > 0:
        profit_factor = float("inf")
    else:
        profit_factor = 0.0

    # Bangun kurva ekuitas harian mark-to-market berbasis slot tetap (1/max_slots)
    all_dates = sorted(
        {
            pd.Timestamp(d)
            for df in data_map.values()
            for d in df.index
            if start_date <= pd.Timestamp(d) <= end_date
        }
    )

    equity = 1.0
    peak = 1.0
    max_dd = 0.0

    # Pra-hitung return harian setiap ticker
    daily_ret_map: dict[str, pd.Series] = {}
    for ticker, df in data_map.items():
        daily_ret_map[ticker] = df["Close"].pct_change().fillna(0.0)

    for dt in all_dates:
        entries_today = [t for t in trades if t["entry_date"] == dt]
        held_today = [
            t for t in trades if t["entry_date"] < dt <= t["exit_date"]
        ]
        total_active = len(entries_today) + len(held_today)
        if total_active > 0:
            weight = min(1.0 / max_slots, 1.0 / total_active)
            port_daily_ret = 0.0

            # Return hari pertama dari harga eksekusi (Open atau Close sinyal) ke Close hari entry
            for t in entries_today:
                df_t = data_map.get(t["ticker"])
                if df_t is not None and dt in df_t.index and t["entry_price"] > 0:
                    close_entry_day = float(df_t.loc[dt, "Close"])
                    first_day_ret = (close_entry_day / t["entry_price"]) - 1.0
                    port_daily_ret += weight * (first_day_ret - buy_fee)

            # Return harian close-to-close untuk posisi yang sudah berjalan
            for t in held_today:
                ticker_rets = daily_ret_map.get(t["ticker"])
                if ticker_rets is not None and dt in ticker_rets.index:
                    day_r = float(ticker_rets.loc[dt])
                    if t["exit_date"] == dt:
                        day_r = day_r - sell_fee
                    port_daily_ret += weight * day_r

            equity *= max(0.0, 1.0 + port_daily_ret)

        if equity > peak:
            peak = equity
        dd = (equity - peak) / peak if peak > 0 else 0.0
        if dd < max_dd:
            max_dd = dd

    return {
        "trades": len(trades),
        "win_rate_pct": win_rate_pct,
        "avg_return_pct": avg_return_pct,
        "profit_factor": profit_factor,
        "max_drawdown_pct": abs(max_dd) * 100.0,
        "strategy_return_pct": (equity - 1.0) * 100.0,
        "buy_hold_return_pct": bh_avg_pct,
    }


def run_backtest_for_config(
    market_key: str,
    config: dict[str, Any],
    data_map: dict[str, pd.DataFrame],
) -> dict[str, dict[str, Any]]:
    """Menjalankan backtest untuk Full, In-Sample, dan Out-of-Sample."""
    indicators = load_enabled_indicators(config)
    all_trades: list[dict[str, Any]] = []

    for ticker, df in data_map.items():
        ticker_trades = _simulate_ticker(
            ticker=ticker,
            df=df,
            config=config,
            market_key=market_key,
            indicators=indicators,
        )
        all_trades.extend(ticker_trades)

    all_dates = sorted({pd.Timestamp(d) for df in data_map.values() for d in df.index})
    if not all_dates:
        return {}

    bt_cfg = config.get("backtest", {}) or {}
    in_sample_ratio = float(bt_cfg.get("in_sample_ratio", 0.7))
    split_idx = max(1, min(len(all_dates) - 2, int(len(all_dates) * in_sample_ratio)))

    start_date = all_dates[0]
    split_date = all_dates[split_idx]
    end_date = all_dates[-1]

    fees_cfg = ((bt_cfg.get("fees") or {}).get(market_key)) or {}
    buy_fee = float(fees_cfg.get("buy", 0.0))
    sell_fee = float(fees_cfg.get("sell", 0.0))

    in_sample_trades = [t for t in all_trades if t["entry_date"] <= split_date]
    out_sample_trades = [t for t in all_trades if t["entry_date"] > split_date]

    return {
        "full": {
            "range": f"{start_date.strftime('%Y-%m-%d')} s/d {end_date.strftime('%Y-%m-%d')}",
            **_compute_metrics(all_trades, data_map, start_date, end_date, buy_fee, sell_fee),
        },
        "in_sample": {
            "range": f"{start_date.strftime('%Y-%m-%d')} s/d {split_date.strftime('%Y-%m-%d')}",
            **_compute_metrics(
                in_sample_trades, data_map, start_date, split_date, buy_fee, sell_fee
            ),
        },
        "out_of_sample": {
            "range": f"{split_date.strftime('%Y-%m-%d')} s/d {end_date.strftime('%Y-%m-%d')}",
            **_compute_metrics(
                out_sample_trades, data_map, split_date, end_date, buy_fee, sell_fee
            ),
        },
    }


def _print_metrics_block(title: str, stats: dict[str, Any]) -> None:
    pf = "INF" if stats["profit_factor"] == float("inf") else f"{stats['profit_factor']:.2f}"
    print(f"\n--- {title} ({stats['range']}) ---")
    print(f"Jumlah Transaksi     : {stats['trades']}")
    print(f"Win Rate             : {stats['win_rate_pct']:.2f}%")
    print(f"Rata-rata Return/Tx  : {stats['avg_return_pct']:+.2f}%")
    print(f"Profit Factor        : {pf}")
    print(f"Max Drawdown         : -{stats['max_drawdown_pct']:.2f}%")
    print(f"Return Portofolio    : {stats['strategy_return_pct']:+.2f}%")
    print(f"Buy & Hold (Universe): {stats['buy_hold_return_pct']:+.2f}%")


def _run_comparison(
    market_key: str, base_config: dict[str, Any], data_map: dict[str, pd.DataFrame]
) -> None:
    scenarios: list[tuple[str, dict[str, Any]]] = []

    # 1. Variasi min_down_streak pada ma_pullback saja
    for streak in (1, 2, 3):
        cfg = copy.deepcopy(base_config)
        cfg["combine_mode"] = "AND"
        cfg["indicators"]["ma_pullback"]["enabled"] = True
        cfg["indicators"]["ma_pullback"]["min_down_streak"] = streak
        cfg["indicators"]["rsi_oversold"]["enabled"] = False
        cfg["indicators"]["volume_spike"]["enabled"] = False
        scenarios.append((f"ma_pullback (streak>={streak})", cfg))

    # 2. Kombinasi ma_pullback + rsi_oversold (AND)
    cfg_rsi = copy.deepcopy(base_config)
    cfg_rsi["combine_mode"] = "AND"
    cfg_rsi["indicators"]["ma_pullback"]["enabled"] = True
    cfg_rsi["indicators"]["ma_pullback"]["min_down_streak"] = 1
    cfg_rsi["indicators"]["rsi_oversold"]["enabled"] = True
    cfg_rsi["indicators"]["volume_spike"]["enabled"] = False
    scenarios.append(("ma_pullback + rsi_oversold", cfg_rsi))

    # 3. Kombinasi ma_pullback + volume_spike (AND)
    cfg_vol = copy.deepcopy(base_config)
    cfg_vol["combine_mode"] = "AND"
    cfg_vol["indicators"]["ma_pullback"]["enabled"] = True
    cfg_vol["indicators"]["ma_pullback"]["min_down_streak"] = 1
    cfg_vol["indicators"]["rsi_oversold"]["enabled"] = False
    cfg_vol["indicators"]["volume_spike"]["enabled"] = True
    scenarios.append(("ma_pullback + volume_spike", cfg_vol))

    # 4. rsi_oversold saja
    cfg_rsi_only = copy.deepcopy(base_config)
    cfg_rsi_only["combine_mode"] = "AND"
    cfg_rsi_only["indicators"]["ma_pullback"]["enabled"] = False
    cfg_rsi_only["indicators"]["rsi_oversold"]["enabled"] = True
    cfg_rsi_only["indicators"]["volume_spike"]["enabled"] = False
    scenarios.append(("rsi_oversold saja", cfg_rsi_only))

    print("\n" + "=" * 88)
    print(f"PERBANDINGAN SKENARIO BACKTEST ({market_key.upper()} - OUT-OF-SAMPLE & FULL)")
    print("=" * 88)
    header = (
        f"{'Skenario':<28} | {'Period':<4} | {'Tx':>4} | {'Win%':>6} | "
        f"{'AvgTx%':>7} | {'PF':>5} | {'MaxDD%':>7} | {'Port%':>7} | {'B&H%':>7}"
    )
    print(header)
    print("-" * len(header))

    for label, cfg in scenarios:
        res = run_backtest_for_config(market_key, cfg, data_map)
        for tag, key in (("FULL", "full"), ("OOS", "out_of_sample")):
            s = res[key]
            pf = "INF" if s["profit_factor"] == float("inf") else f"{s['profit_factor']:.2f}"
            print(
                f"{label:<28} | {tag:<4} | {s['trades']:>4} | {s['win_rate_pct']:>5.1f}% | "
                f"{s['avg_return_pct']:>+6.2f}% | {pf:>5} | -{s['max_drawdown_pct']:>5.2f}% | "
                f"{s['strategy_return_pct']:>+6.2f}% | {s['buy_hold_return_pct']:>+6.2f}%"
            )


def _print_limitations() -> None:
    print("\n=== KETERBATASAN BACKTEST (WAJIB DIPAHAMI) ===")
    print(
        "1. Survivor Bias: Daftar saham di idx.txt/us.txt hanya berisi emiten yang bertahan "
        "dan likuid hari ini. Saham yang dulunya masuk indeks tetapi bangkrut/delisting tidak "
        "ikut terhitung, sehingga hasil historis bisa tampak lebih optimistis."
    )
    print(
        "2. Slippage & Gap Risk: Eksekusi nyata di pasar bisa berbeda dari harga Open/Close "
        "karena antrean order book, spread bid-ask, atau auto-rejection (ARA/ARB di IDX)."
    )
    print(
        "3. Data Adjusted: Data yfinance (auto_adjust=True) menyesuaikan harga historis dengan "
        "dividen dan stock split di masa depan; meski standar industri, ini bukan harga mentah saat itu."
    )
    print(
        "4. Bukan Jaminan Masa Depan: Kinerja historis (terutama In-Sample) tidak menjamin "
        "hasil di masa depan. Selalu perhatikan hasil Out-of-Sample sebelum memakai parameter baru."
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Backtest Screener Saham IDX & US (memakai modul indikator yang sama)."
    )
    parser.add_argument(
        "--market",
        choices=["idx", "us"],
        required=True,
        help="Pasar yang diuji (idx atau us).",
    )
    parser.add_argument(
        "--period",
        default=None,
        help="Periode data yfinance (misal 5y). Default mengikuti config.yaml.",
    )
    parser.add_argument(
        "--config",
        default="config.yaml",
        help="Path ke file config.yaml.",
    )
    parser.add_argument(
        "--compare",
        action="store_true",
        help="Bandingkan beberapa kombinasi indikator dan min_down_streak sekaligus.",
    )
    args = parser.parse_args()

    config_path = Path(args.config).resolve()
    base_dir = config_path.parent
    config = load_config(str(config_path))

    bt_cfg = config.get("backtest", {}) or {}
    period = args.period or str(bt_cfg.get("period", "5y"))
    market_cfg = (config.get("markets") or {}).get(args.market, {})
    universe_path = _resolve_path(
        base_dir, market_cfg.get("universe_file", f"{args.market}.txt")
    )
    tickers = load_universe(universe_path)

    print(
        f"[{args.market.upper()}] Mengunduh data {len(tickers)} saham untuk backtest (period={period})..."
    )
    data_map, failed = fetch_multiple_tickers(tickers, period=period)

    print(f"Berhasil unduh: {len(data_map)} saham | Gagal: {len(failed)}")
    if not data_map:
        print("Tidak ada data yang bisa diuji.")
        return

    enabled_names = [ind.name for ind in load_enabled_indicators(config)]
    print(
        f"\nKonfigurasi aktif: combine_mode={config.get('combine_mode')} | "
        f"indikator={enabled_names} | eksekusi={bt_cfg.get('execution_price', 'next_open')}"
    )

    results = run_backtest_for_config(args.market, config, data_map)
    _print_metrics_block("FULL PERIOD", results["full"])
    _print_metrics_block("IN-SAMPLE (Data Latih)", results["in_sample"])
    _print_metrics_block("OUT-OF-SAMPLE (Data Uji)", results["out_of_sample"])

    if args.compare:
        _run_comparison(args.market, config, data_map)

    _print_limitations()


if __name__ == "__main__":
    main()
