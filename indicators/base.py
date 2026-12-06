"""Kelas dasar (interface) untuk semua indikator teknikal screener."""

from abc import ABC, abstractmethod
from typing import Any

import pandas as pd


class BaseIndicator(ABC):
    """Interface seragam untuk setiap indikator.

    Untuk menambah indikator baru:
    1. Buat class turunan BaseIndicator di folder indicators/.
    2. Implementasikan `name` dan `check_entry(df) -> (bool, dict)`.
    3. Opsional: override `check_exit(df, signal) -> (bool, list[str])`.
    4. Daftarkan di `INDICATOR_REGISTRY` pada `indicators/__init__.py`
       dan tambahkan blok konfigurasinya di `config.yaml`.
    """

    name: str = "base"

    def __init__(self, params: dict[str, Any] | None = None) -> None:
        self.params: dict[str, Any] = params or {}

    @abstractmethod
    def check_entry(self, df: pd.DataFrame) -> tuple[bool, dict[str, Any]]:
        """Evaluasi apakah bar terakhir memenuhi syarat entry indikator ini.

        Args:
            df: DataFrame OHLCV harian dengan DatetimeIndex terurut naik.

        Returns:
            Tuple (terpenuhi: bool, detail: dict).
        """
        raise NotImplementedError

    def check_exit(
        self, df: pd.DataFrame, signal: dict[str, Any]
    ) -> tuple[bool, list[str]]:
        """Evaluasi syarat exit khusus indikator (opsional).

        Secara default mengembalikan (False, []) karena aturan exit global
        ditangani secara terpusat di `check_global_exit`.
        """
        return False, []
