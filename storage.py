"""Penyimpanan status sinyal aktif (active_signals.json) & riwayat keluar (closed_signals.json)."""

import json
from pathlib import Path
from typing import Any


def load_signals(path: str = "active_signals.json") -> dict[str, dict[str, Any]]:
    """Membaca active_signals.json secara aman; kembalikan {} jika hilang/kosong/corrupt."""
    file_path = Path(path)
    if not file_path.exists():
        return {}
    try:
        raw = file_path.read_text(encoding="utf-8").strip()
        if not raw:
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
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


def append_closed_signals(
    closed_entries: list[dict[str, Any]], path: str = "closed_signals.json", max_keep: int = 500
) -> None:
    """Menyimpan riwayat sinyal yang sudah keluar beserta alasan keluarnya (TP / SL / 10 hari)."""
    if not closed_entries:
        return
    file_path = Path(path)
    existing: list[dict[str, Any]] = []
    if file_path.exists():
        try:
            raw = file_path.read_text(encoding="utf-8").strip()
            loaded = json.loads(raw) if raw else []
            if isinstance(loaded, list):
                existing = loaded
        except (json.JSONDecodeError, OSError, ValueError):
            existing = []
    combined = (existing + closed_entries)[-max_keep:]
    file_path.parent.mkdir(parents=True, exist_ok=True)
    file_path.write_text(
        json.dumps(combined, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
