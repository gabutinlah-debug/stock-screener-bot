"""Penyimpanan status sinyal aktif di active_signals.json secara aman."""

import json
from pathlib import Path
from typing import Any


def load_signals(path: str = "active_signals.json") -> dict[str, dict[str, Any]]:
    """Membaca active_signals.json.

    Jika file belum ada, kosong, atau rusak (corrupt JSON), kembalikan {}
    agar bot tetap bisa berjalan normal tanpa crash.
    """
    file_path = Path(path)
    if not file_path.exists():
        return {}

    try:
        raw = file_path.read_text(encoding="utf-8").strip()
        if not raw:
            return {}
        data = json.loads(raw)
        if not isinstance(data, dict):
            return {}
        return data
    except (json.JSONDecodeError, OSError, ValueError):
        return {}


def save_signals(
    signals: dict[str, dict[str, Any]], path: str = "active_signals.json"
) -> None:
    """Menyimpan dictionary sinyal aktif ke file JSON dengan format rapi."""
    file_path = Path(path)
    file_path.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(signals, indent=2, ensure_ascii=False, sort_keys=True)
    file_path.write_text(serialized + "\n", encoding="utf-8")
