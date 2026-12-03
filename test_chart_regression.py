"""Compatibility entrypoint for the single maintained chart regression suite."""
from pathlib import Path
import runpy
runpy.run_path(str(Path(__file__).resolve().parent / 'tests' / 'test_chart_regression.py'), run_name='__main__')
