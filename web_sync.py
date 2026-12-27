"""Endpoint Flask ringan untuk memicu sinkronisasi harian data saham ke Cloudflare KV."""

from __future__ import annotations

import hmac
import os
from pathlib import Path
import subprocess
import sys

from flask import Flask, jsonify, request

from sync_kv import load_dotenv_file

BASE_DIR = Path(__file__).resolve().parent
load_dotenv_file(BASE_DIR / ".env")

app = Flask(__name__)


@app.get("/")
def health():
    return jsonify({"ok": True, "service": "stock-screener-sync"})


@app.route("/sync", methods=["GET", "POST"])
def trigger_sync():
    load_dotenv_file(BASE_DIR / ".env")
    expected = os.environ.get("SYNC_SECRET", "").strip()
    provided = (
        request.headers.get("X-Sync-Secret", "").strip()
        or request.args.get("secret", "").strip()
    )
    if not expected or not hmac.compare_digest(provided, expected):
        return jsonify({"ok": False, "error": "Unauthorized"}), 403

    market = (request.args.get("market") or "idx").strip().lower()
    if market not in ("idx", "us"):
        return jsonify({"ok": False, "error": "Invalid market"}), 400

    try:
        proc = subprocess.run(
            [sys.executable, str(BASE_DIR / "sync_kv.py"), "--markets", market],
            cwd=str(BASE_DIR),
            capture_output=True,
            text=True,
            timeout=240,
        )
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "market": market, "error": "Timeout after 240s"}), 500

    output = (proc.stdout or proc.stderr)[-800:]
    status_code = 200 if proc.returncode == 0 else 500
    return (
        jsonify(
            {
                "ok": proc.returncode == 0,
                "market": market,
                "returncode": proc.returncode,
                "output": output,
            }
        ),
        status_code,
    )
