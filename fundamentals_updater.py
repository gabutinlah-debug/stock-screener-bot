"""Pengunduh paralel data fundamental (PER, PBV, ROE, Dividen) & profil bisnis perusahaan."""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
from typing import Any

import yfinance as yf

from data_fetcher import load_universe

SECTOR_ID: dict[str, str] = {
    "Financial Services": "Jasa Keuangan",
    "Communication Services": "Telekomunikasi & Media",
    "Basic Materials": "Bahan Baku & Tambang",
    "Energy": "Energi",
    "Consumer Defensive": "Konsumsi Primer",
    "Consumer Cyclical": "Konsumsi Siklikal",
    "Technology": "Teknologi",
    "Healthcare": "Kesehatan",
    "Industrials": "Industri",
    "Real Estate": "Properti & Real Estat",
    "Utilities": "Utilitas",
}


def _short_code(ticker: str) -> str:
    return ticker[:-3] if ticker.endswith(".JK") else ticker


def _safe_float(val: Any, min_val: float | None = None, max_val: float | None = None) -> float | None:
    if val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    if f != f:  # NaN
        return None
    if min_val is not None and f < min_val:
        return None
    if max_val is not None and f > max_val:
        return None
    return f


def _trim_summary(text: str, max_len: int = 360) -> str:
    cleaned = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(cleaned) <= max_len:
        return cleaned
    cut = cleaned[:max_len]
    # Potong di akhir kalimat jika memungkinkan
    last_dot = max(cut.rfind(". "), cut.rfind(".\n"))
    if last_dot > max_len * 0.45:
        return cut[: last_dot + 1].strip()
    last_space = cut.rfind(" ")
    return (cut[:last_space] if last_space > 0 else cut).strip() + "..."


def _extract_founded_and_city(summary: str) -> tuple[str | None, str | None]:
    founded = None
    m_year = re.search(
        r"\b(?:founded|incorporated|established)\s+(?:in\s+)?(\d{4})\b",
        summary,
        flags=re.IGNORECASE,
    )
    if m_year:
        founded = m_year.group(1)

    city = None
    m_city = re.search(
        r"\b(?:headquartered|based)\s+in\s+([A-Z][A-Za-z\s.-]{2,35}?)(?:,|\.|;|\s+and\b)",
        summary,
    )
    if m_city:
        city = m_city.group(1).strip()
    return founded, city


def _fetch_one(ticker: str) -> tuple[str, dict[str, Any] | None, dict[str, Any] | None]:
    short = _short_code(ticker)
    try:
        info = yf.Ticker(ticker).info or {}
        if not isinstance(info, dict) or not info:
            return short, None, None

        pe = _safe_float(info.get("trailingPE"), min_val=0.01, max_val=5000.0)
        pbv = _safe_float(info.get("priceToBook"), min_val=0.01, max_val=1000.0)
        roe_raw = _safe_float(info.get("returnOnEquity"), min_val=-5.0, max_val=10.0)
        roe = round(roe_raw * 100.0, 2) if roe_raw is not None else None
        dy = _safe_float(info.get("dividendYield"), min_val=0.0, max_val=100.0)
        mc = _safe_float(info.get("marketCap"), min_val=0.0)

        today_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        fund = {
            "pe": round(pe, 2) if pe is not None else None,
            "pbv": round(pbv, 2) if pbv is not None else None,
            "roe": roe,
            "dy": round(dy, 2) if dy is not None else None,
            "mc": int(mc) if mc is not None else None,
            "ts": today_str,
        }

        raw_sector = str(info.get("sector") or "").strip()
        sector_id = SECTOR_ID.get(raw_sector, raw_sector or "-")
        industry = str(info.get("industry") or "").strip() or "-"
        name = str(info.get("longName") or info.get("shortName") or short).strip()
        summary = str(info.get("longBusinessSummary") or "").strip()
        founded, extracted_city = _extract_founded_and_city(summary)
        city = str(info.get("city") or "").strip() or extracted_city

        prof: dict[str, Any] = {
            "n": name,
            "sec": sector_id,
            "ind": industry,
            "sum": _trim_summary(summary, max_len=360),
        }
        if founded:
            prof["f"] = founded
        if city:
            prof["city"] = city

        return short, fund, prof
    except Exception:
        return short, None, None


def _load_json_dict(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def update_market_fundamentals(
    market_key: str,
    tickers: list[str],
    cache_dir: Path,
    max_age_days: int = 7,
    force: bool = False,
    max_workers: int = 12,
) -> None:
    fund_path = cache_dir / f"fundamentals_{market_key}.json"
    prof_path = cache_dir / f"profiles_{market_key}.json"

    fund_map = _load_json_dict(fund_path)
    prof_map = _load_json_dict(prof_path)

    cutoff = (datetime.now(timezone.utc) - timedelta(days=max_age_days)).strftime("%Y-%m-%d")
    to_fetch: list[str] = []
    for t in tickers:
        s = _short_code(t)
        f_entry = fund_map.get(s)
        p_entry = prof_map.get(s)
        is_fresh = (
            not force
            and isinstance(f_entry, dict)
            and isinstance(p_entry, dict)
            and str(f_entry.get("ts", "")) >= cutoff
        )
        if not is_fresh:
            to_fetch.append(t)

    print(
        f"[{market_key.upper()}] Memperbarui fundamental & profil untuk {len(to_fetch)}/{len(tickers)} saham..."
    )

    if to_fetch:
        ok_count = 0
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = [pool.submit(_fetch_one, t) for t in to_fetch]
            for fut in as_completed(futures):
                short, fund, prof = fut.result()
                if fund is not None:
                    fund_map[short] = fund
                    ok_count += 1
                if prof is not None:
                    prof_map[short] = prof
        print(f"[{market_key.upper()}] Berhasil unduh info: {ok_count}/{len(to_fetch)} saham.")

    cache_dir.mkdir(parents=True, exist_ok=True)
    fund_path.write_text(
        json.dumps(fund_map, separators=(",", ":"), ensure_ascii=False, sort_keys=True),
        encoding="utf-8",
    )
    prof_path.write_text(
        json.dumps(prof_map, separators=(",", ":"), ensure_ascii=False, sort_keys=True),
        encoding="utf-8",
    )
    print(
        f"[{market_key.upper()}] Tersimpan: {fund_path.name} ({len(fund_map)}) & {prof_path.name} ({len(prof_map)})"
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Perbarui cache fundamental & profil bisnis perusahaan dari Yahoo Finance."
    )
    parser.add_argument("--market", choices=["idx", "us", "all"], default="all")
    parser.add_argument("--config", default="config.yaml")
    parser.add_argument("--max-age-days", type=int, default=7)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    import yaml

    config_path = Path(args.config).resolve()
    base_dir = config_path.parent
    with config_path.open("r", encoding="utf-8") as f:
        config = yaml.safe_load(f) or {}

    snap_dir = (config.get("data") or {}).get("snapshot_dir", "cache")
    cache_dir = Path(snap_dir) if Path(snap_dir).is_absolute() else (base_dir / snap_dir).resolve()

    markets = ["idx", "us"] if args.market == "all" else [args.market]
    for m in markets:
        m_cfg = (config.get("markets") or {}).get(m)
        if not m_cfg or not m_cfg.get("enabled", False):
            continue
        u_file = m_cfg.get("universe_file", f"{m}.txt")
        u_path = Path(u_file) if Path(u_file).is_absolute() else (base_dir / u_file).resolve()
        tickers = load_universe(str(u_path))
        update_market_fundamentals(
            market_key=m,
            tickers=tickers,
            cache_dir=cache_dir,
            max_age_days=args.max_age_days,
            force=args.force,
        )


if __name__ == "__main__":
    main()
