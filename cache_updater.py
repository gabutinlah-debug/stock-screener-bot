"""Proses terpisah untuk memperbarui cache SQLite lokal & snapshot JSON harian."""

import argparse
from pathlib import Path
from typing import Any

import yaml

from cache_manager import (
    build_market_snapshot,
    load_market_from_cache,
    save_snapshot,
    update_market_cache,
)
from data_fetcher import load_universe


def _resolve_path(base_dir: Path, target: str) -> str:
    p = Path(target)
    return str(p if p.is_absolute() else (base_dir / p).resolve())


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Perbarui cache SQLite lokal dan snapshot JSON untuk scan instan."
    )
    parser.add_argument("--market", choices=["idx", "us", "all"], default="all")
    parser.add_argument("--config", default="config.yaml")
    parser.add_argument(
        "--no-fetch",
        action="store_true",
        help="Bangun ulang snapshot langsung dari cache SQLite lokal tanpa mengunduh ulang.",
    )
    args = parser.parse_args()

    config_path = Path(args.config).resolve()
    base_dir = config_path.parent
    with config_path.open("r", encoding="utf-8") as f:
        config: dict[str, Any] = yaml.safe_load(f) or {}

    data_cfg = config.get("data") or {}
    db_path = _resolve_path(base_dir, data_cfg.get("cache_db", "cache/market_cache.sqlite"))
    snap_dir = Path(_resolve_path(base_dir, data_cfg.get("snapshot_dir", "cache")))
    period = str(data_cfg.get("period", "2y"))
    min_days = int(data_cfg.get("min_trading_days", 252))

    markets = ["idx", "us"] if args.market == "all" else [args.market]
    for market_key in markets:
        m_cfg = (config.get("markets") or {}).get(market_key)
        if not m_cfg or not m_cfg.get("enabled", False):
            continue

        universe_path = _resolve_path(
            base_dir, m_cfg.get("universe_file", f"{market_key}.txt")
        )
        tickers = load_universe(universe_path)
        if args.no_fetch:
            print(f"[{market_key.upper()}] Memuat cache SQLite lokal untuk {len(tickers)} saham...")
            data_map = load_market_from_cache(db_path=db_path, tickers=tickers)
            failed = []
        else:
            print(f"[{market_key.upper()}] Memperbarui cache untuk {len(tickers)} saham...")
            data_map, failed = update_market_cache(
                db_path=db_path,
                tickers=tickers,
                period=period,
                min_trading_days=min_days,
            )
        snapshot = build_market_snapshot(
            market_key=market_key,
            tickers=tickers,
            data_map=data_map,
            failed_tickers=failed,
            config=config,
            fundamentals_dir=snap_dir,
        )
        snap_file = snap_dir / f"snapshot_{market_key}.json"
        save_snapshot(snapshot, str(snap_file))
        print(
            f"[{market_key.upper()}] Snapshot tersimpan: {snap_file} | "
            f"valid={snapshot['valid_count']} | likuid={snapshot['liquid_count']} | "
            f"data_kurang={snapshot['short_history_count']} | bolong={snapshot['gap_count']} | "
            f"gagal={len(failed)} | as_of={snapshot['as_of_date']}"
        )


if __name__ == "__main__":
    main()
