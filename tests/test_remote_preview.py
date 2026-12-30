"""Wire skills/remote-preview/scripts/test_preview.py into `python3 -m unittest discover -s tests`."""

from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

TEST_FILE = Path(__file__).resolve().parents[1] / "skills" / "remote-preview" / "scripts" / "test_preview.py"


def load_tests(loader: unittest.TestLoader, _tests: unittest.TestSuite, _pattern: str) -> unittest.TestSuite:
    spec = importlib.util.spec_from_file_location("kitto_remote_preview_tests", TEST_FILE)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return loader.loadTestsFromModule(module)
