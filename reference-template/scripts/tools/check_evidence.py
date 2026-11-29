#!/usr/bin/env python3
"""Check that an evidence file exists and is not empty.

Usage:
    python scripts/tools/check_evidence.py EVIDENCE.md

This is a convenience helper for the agent. agens's declared stage validators
remain authoritative; this script only catches an empty or missing file before
the agent calls ``stage.complete``.
"""

from pathlib import Path
import sys


def main() -> int:
    target = Path(sys.argv[1] if len(sys.argv) > 1 else "EVIDENCE.md")
    if not target.is_file():
        print(f"missing: {target}", file=sys.stderr)
        return 1
    text = target.read_text(encoding="utf-8").strip()
    if not text:
        print(f"empty: {target}", file=sys.stderr)
        return 1
    print(f"ok: {target} ({len(text)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
