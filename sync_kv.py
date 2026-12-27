"""Sinkronisasi harian data saham (IDX & US) ke Cloudflare KV untuk PythonAnywhere Free."""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import html
import os
from pathlib import Path
import sys
from typing import Any

import requests
import yaml

from cache_manager import (
    build_market_snapshot,
    save_snapshot,
    update_market_cache,
)
from data_fetcher import load_universe
from notifier import format_date_id, send_telegram_message

WIB_FALLBACK = timezone(timedelta(hours=7))


def load_dotenv_file(env_path: Path) -> None:
    """Muat file .env sederhana (KEY=VALUE) tanpa library tambahan, tidak menimpa env var yang ada."""
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if not key:
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key not in os.environ:
            os.environ[key] = value


def _resolve_path(base_dir: Path, target: str) -> str:
    p = Path(target)
    return str(p if p.is_absolute() else (base_dir / p).resolve())


def upload_to_cloudflare_kv(
    account_id: str,
    namespace_id: str,
    api_token: str,
    kv_key: str,
    file_path: Path,
) -> None:
    """Upload isi file JSON ke Cloudflare Workers KV via REST API."""
    if not file_path.is_file():
        raise FileNotFoundError(f"File JSON tidak ditemukan: {file_path}")

    url = (
        f"https://api.cloudflare.com/client/v4/accounts/{account_id}"
        f"/storage/kv/namespaces/{namespace_id}/values/{kv_key}"
    )
    headers = {
        "Authorization": f"Bearer {api_token}",
        "Content-Type": "application/json",
    }
    payload = file_path.read_bytes()
    resp = requests.put(url, headers=headers, data=payload, timeout=60)
    if not resp.ok:
        raise RuntimeError(
            f"Gagal upload KV '{kv_key}' (HTTP {resp.status_code}): {resp.text[:250]}"
        )
    try:
        body = resp.json()
        if isinstance(body, dict) and body.get("success") is False:
            raise RuntimeError(f"Cloudflare KV menolak '{kv_key}': {body.get('errors')}")
    except ValueError:
        pass


def _build_summary_message(results: list[dict[str, Any]], uploaded_keys: list[str], failed_uploads: list[str]) -> str:
    now_wib = datetime.now(WIB_FALLBACK).strftime("%d %b %Y %H:%M WIB")
    lines = [
        "☁️ <b>Sinkronisasi Cloudflare KV Selesai</b>",
        f"🕒 {html.escape(now_wib)}",
        "",
    ]
    for r in results:
        mk = r["market"].upper()
        if r.get("upload_only"):
            lines.append(f"• <b>{mk}</b>: upload file lokal saja ({html.escape(r['file'])})")
        else:
            as_of = format_date_id(str(r.get("as_of_date") or ""))
            lines.append(
                f"• <b>{mk}</b>: data <b>{html.escape(as_of)}</b> | "
                f"valid={r['valid_count']} | likuid={r['liquid_count']} | gagal={r['failed_count']}"
            )
    if uploaded_keys:
        lines.append("")
        lines.append(f"✅ Terupload ke KV: <code>{html.escape(', '.join(uploaded_keys))}</code>")
    if failed_uploads:
        lines.append("")
        lines.append(f"⚠️ Gagal upload: <code>{html.escape(', '.join(failed_uploads))}</code>")
    return "\n".join(lines)


def main() -> None:
    script_dir = Path(__file__).resolve().parent
    load_dotenv_file(script_dir / ".env")

    parser = argparse.ArgumentParser(
        description="Perbarui snapshot harian IDX/US lalu upload ke Cloudflare KV."
    )
    parser.add_argument(
        "--markets",
        nargs="+",
        choices=["idx", "us"],
        default=["idx", "us"],
        help="Daftar pasar yang disinkronkan (default: idx us).",
    )
    parser.add_argument(
        "--config",
        default="config.yaml",
        help="Lokasi file config.yaml (default: config.yaml).",
    )
    parser.add_argument(
        "--upload-only",
        action="store_true",
        help="Lewati unduh Yahoo Finance; langsung upload file JSON yang ada di cache/.",
    )
    parser.add_argument(
        "--include-profiles",
        action="store_true",
        help="Ikut upload profiles_idx dan profiles_us ke Cloudflare KV.",
    )
    parser.add_argument(
        "--notify",
        action="store_true",
        help="Kirim 1 pesan ringkasan ke Telegram jika TELEGRAM_TOKEN & TELEGRAM_CHAT_ID terisi.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Jalankan update lokal tanpa upload ke Cloudflare KV.",
    )
    args = parser.parse_args()

    config_path = Path(args.config)
    if not config_path.is_absolute():
        candidate = (script_dir / config_path).resolve()
        config_path = candidate if candidate.exists() else config_path.resolve()
    base_dir = config_path.parent

    with config_path.open("r", encoding="utf-8") as f:
        config: dict[str, Any] = yaml.safe_load(f) or {}

    data_cfg = config.get("data") or {}
    db_path = _resolve_path(base_dir, data_cfg.get("cache_db", "cache/market_cache.sqlite"))
    snap_dir = Path(_resolve_path(base_dir, data_cfg.get("snapshot_dir", "cache")))
    period = str(data_cfg.get("period", "2y"))
    min_days = int(data_cfg.get("min_trading_days", 252))

    # Deduplikasi urutan markets
    markets: list[str] = []
    for mk in args.markets:
        if mk not in markets:
            markets.append(mk)

    cf_account_id = os.environ.get("CF_ACCOUNT_ID", "").strip()
    cf_namespace_id = os.environ.get("CF_KV_NAMESPACE_ID", "").strip()
    cf_api_token = os.environ.get("CF_API_TOKEN", "").strip()

    if not args.dry_run and not (cf_account_id and cf_namespace_id and cf_api_token):
        print(
            "[ERROR] CF_ACCOUNT_ID, CF_KV_NAMESPACE_ID, atau CF_API_TOKEN belum disetel "
            "di environment atau file .env.",
            file=sys.stderr,
        )
        sys.exit(1)

    results: list[dict[str, Any]] = []
    uploaded_keys: list[str] = []
    failed_uploads: list[str] = []

    for market_key in markets:
        snap_file = snap_dir / f"snapshot_{market_key}.json"
        if args.upload_only:
            print(f"[{market_key.upper()}] Mode --upload-only: memakai {snap_file}")
            results.append({"market": market_key, "upload_only": True, "file": snap_file.name})
        else:
            m_cfg = (config.get("markets") or {}).get(market_key) or {}
            universe_path = _resolve_path(
                base_dir, m_cfg.get("universe_file", f"{market_key}.txt")
            )
            tickers = load_universe(universe_path)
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
            save_snapshot(snapshot, str(snap_file))
            print(
                f"[{market_key.upper()}] Snapshot tersimpan: {snap_file} | "
                f"valid={snapshot['valid_count']} | likuid={snapshot['liquid_count']} | "
                f"data_kurang={snapshot['short_history_count']} | bolong={snapshot['gap_count']} | "
                f"gagal={len(failed)} | as_of={snapshot['as_of_date']}"
            )
            results.append(
                {
                    "market": market_key,
                    "upload_only": False,
                    "as_of_date": snapshot.get("as_of_date", ""),
                    "valid_count": snapshot.get("valid_count", 0),
                    "liquid_count": snapshot.get("liquid_count", 0),
                    "failed_count": len(failed),
                }
            )

        if not args.dry_run:
            kv_key = f"snapshot_{market_key}"
            try:
                upload_to_cloudflare_kv(
                    cf_account_id, cf_namespace_id, cf_api_token, kv_key, snap_file
                )
                size_kb = snap_file.stat().st_size / 1024
                print(f"[KV] Upload berhasil: {kv_key} ({size_kb:.1f} KB)")
                uploaded_keys.append(kv_key)
            except Exception as exc:
                print(f"[KV ERROR] {exc}", file=sys.stderr)
                failed_uploads.append(kv_key)

    if args.include_profiles:
        for market_key in ("idx", "us"):
            prof_file = snap_dir / f"profiles_{market_key}.json"
            if not prof_file.is_file():
                print(f"[KV SKIP] {prof_file.name} tidak ditemukan.")
                continue
            if args.dry_run:
                print(f"[DRY-RUN] Akan upload profiles_{market_key} ({prof_file})")
                continue
            kv_key = f"profiles_{market_key}"
            try:
                upload_to_cloudflare_kv(
                    cf_account_id, cf_namespace_id, cf_api_token, kv_key, prof_file
                )
                size_kb = prof_file.stat().st_size / 1024
                print(f"[KV] Upload berhasil: {kv_key} ({size_kb:.1f} KB)")
                uploaded_keys.append(kv_key)
            except Exception as exc:
                print(f"[KV ERROR] {exc}", file=sys.stderr)
                failed_uploads.append(kv_key)

    if args.notify:
        tg_token = os.environ.get("TELEGRAM_TOKEN", "").strip()
        tg_chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
        if tg_token and tg_chat:
            try:
                msg = _build_summary_message(results, uploaded_keys, failed_uploads)
                send_telegram_message(msg, token=tg_token, chat_id=tg_chat, parse_mode="HTML")
                print("[TELEGRAM] Ringkasan sinkronisasi terkirim.")
            except Exception as exc:
                print(f"[TELEGRAM WARN] Gagal kirim notifikasi: {exc}", file=sys.stderr)
        else:
            print("[TELEGRAM SKIP] TELEGRAM_TOKEN atau TELEGRAM_CHAT_ID tidak disetel.")

    if failed_uploads:
        sys.exit(1)


if __name__ == "__main__":
    main()
