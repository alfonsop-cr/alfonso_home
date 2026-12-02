#!/usr/bin/env python3
"""Exit 0 unless both exchange-rate sources failed.

MONEX and BAC are read in separate steps. A failed MONEX read must not
turn the job red: bac.json is still published, monex.json is left untouched
by update_monex.py, and this step prints a GitHub warning. The job fails
only when neither source produced a file.
"""
from __future__ import annotations

import sys


def decide(monex_outcome: str, bac_outcome: str) -> tuple[int, list[str]]:
    monex_ok = monex_outcome == "success"
    bac_ok = bac_outcome == "success"
    if monex_ok and bac_ok:
        return 0, []
    if not monex_ok and not bac_ok:
        return 1, [
            "::error::MONEX y BAC fallaron "
            f"(monex={monex_outcome} bac={bac_outcome})"
        ]
    lines: list[str] = []
    if not monex_ok:
        lines.append(
            "::warning::No se pudo actualizar MONEX; se conserva el último "
            f"monex.json (outcome={monex_outcome})"
        )
    if not bac_ok:
        lines.append(
            "::warning::No se pudo actualizar BAC; se conserva el último "
            f"bac.json (outcome={bac_outcome})"
        )
    return 0, lines


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv if argv is None else argv)
    if len(args) != 3:
        print(
            "usage: fx_job_result.py <monex_outcome> <bac_outcome>",
            file=sys.stderr,
        )
        return 2
    code, lines = decide(args[1], args[2])
    for line in lines:
        print(line, flush=True)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
