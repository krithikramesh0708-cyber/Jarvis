#!/usr/bin/env python3
"""Download or top up years of Alpaca history for the scanner's universe.

  python history.py            # 3 years (first run takes roughly 15-25 minutes)
  python history.py --years 5
"""
from __future__ import annotations

import argparse
import sys

import alpaca
import config as C


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--years", type=float, default=3.0)
    args = ap.parse_args()
    try:
        alpaca.update(C.UNIVERSE, args.years)
    except alpaca.AlpacaError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    print(f"Done. History runs through {alpaca.history_end():%Y-%m-%d %H:%M} ET.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
