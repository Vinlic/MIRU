#!/usr/bin/env python3
"""Download the four CC0 VRM characters from the public vrm-samples repo.

They are bundled under frontend/public/models already; this script restores
them if the folder was emptied.

Usage: python3 scripts/fetch_avatars.py
"""
from __future__ import annotations

import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "frontend" / "public" / "models"
BASE = "https://raw.githubusercontent.com/madjin/vrm-samples/master/vroid/beta/"

AVATARS = {
    "shino.vrm": "Sendagaya_Shino.vrm",
    "victoria.vrm": "Victoria_Rubin.vrm",
    "vita.vrm": "Vita.vrm",
    "vivi.vrm": "Vivi.vrm",
}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for local, remote in AVATARS.items():
        dest = OUT / local
        if dest.exists() and dest.stat().st_size > 5_000_000:
            print(f"  ✓ {local} (cached, {dest.stat().st_size/1e6:.1f} MB)")
            continue
        url = BASE + urllib.request.quote(remote)
        print(f"  ↓ {remote} -> {local}")
        req = urllib.request.Request(url, headers={"User-Agent": "MIRU-fetch/1.0"})
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
        dest.write_bytes(data)
        print(f"  ✓ {local} ({len(data)/1e6:.1f} MB)")
    print("Avatars are ready. License: CC0 (see frontend/public/models/CREDITS.md).")


if __name__ == "__main__":
    main()
