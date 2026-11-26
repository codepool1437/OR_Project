"""Export submitted-paper dashboard evidence without using the current scheduler."""

import argparse
import csv
import io
import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
REVISION = "b237dec02edc274f4dda85b2109f58c2ba5d0417"


def _git(*args: str) -> bytes:
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


def _blob(object_name: str) -> str:
    return _git("cat-file", "blob", object_name).decode("utf-8")


def _number(value: str) -> int | float | None:
    if value == "":
        return None
    try:
        return int(value)
    except ValueError:
        return float(value)


def _csv_rows(object_name: str) -> list[dict[str, str | int | float | None]]:
    return [
        {key: value if key == "policy" else _number(value) for key, value in row.items()}
        for row in csv.DictReader(io.StringIO(_blob(object_name)))
    ]


def _synthetic() -> tuple[list[dict[str, str | float]], str]:
    columns = {
        "sla_violation_rate": ("sla_violation_rate", 4),
        "avg_wait": ("average_waiting_time", 4),
        "p95_wait": ("p95_waiting_time", 4),
        "completion_fairness": ("fairness_index", 6),
        "useful_work_ratio": ("useful_work_ratio", 4),
    }
    paper = f"{REVISION}:paper.tex"
    table = _blob(paper).split(r"\label{tab:synthetic}", 1)[1]
    table = table.split(r"\midrule", 1)[1].split(r"\bottomrule", 1)[0]
    published = {}
    for line in table.strip().splitlines():
        policy, *values = line.strip().removesuffix(r"\\").split("&")
        published[policy.strip()] = dict(zip(columns, map(float, values), strict=True))

    args = ("--requests", "1000", "--seed", "42", "--arrival-rate", "5", "--workers", "1")
    archive = _git("archive", "--format=zip", REVISION, "src/*.py")
    with TemporaryDirectory(prefix="submitted-paper-") as directory:
        with ZipFile(io.BytesIO(archive)) as sources:
            sources.extractall(directory)
        output = subprocess.check_output(
            [sys.executable, "-B", "-E", "-S", "-m", "src.run_comparison", *args],
            cwd=directory,
        )
    replay = json.loads(output)

    table_source = f"{paper} (tab:synthetic; submitted PDF Table II)"
    if replay.keys() == published.keys() and all(
        round(replay[policy][legacy], digits) == row[field]
        for policy, row in published.items()
        for field, (legacy, digits) in columns.items()
    ):
        # Keep replay precision beyond the table without platform-specific float noise.
        selected = {
            policy: {
                field: round(replay[policy][legacy], 10)
                for field, (legacy, _) in columns.items()
            }
            for policy in published
        }
        source = (
            f"Verified against {table_source}; regenerated from archived sources with "
            f"python -m src.run_comparison {' '.join(args)}"
        )
    else:
        selected = published
        source = f"Rounded values extracted from {table_source}; the archived replay did not match."
    return [{"policy": policy, **row} for policy, row in selected.items()], source


def build_evidence() -> dict[str, object]:
    trace_source = f"{REVISION}:results/gentd26_scheduler_comparison.csv"
    paired_source = f"{REVISION}:results/research_evaluation.json"
    milp_source = f"{REVISION}:results/ground_truth_comparison.csv"
    synthetic, synthetic_source = _synthetic()
    trace = _csv_rows(trace_source)
    for row in trace:
        row.update(
            sla_violation_rate=row["sla_rate"],
            avg_wait=row["avg_wait_s"],
            p95_wait=row["p95_wait_s"],
            completion_fairness=row["fairness"],
        )
    return {
        "revision": REVISION,
        "synthetic": synthetic,
        "trace": trace,
        "paired": json.loads(_blob(paired_source)),
        "milp": _csv_rows(milp_source),
        "sources": {
            "synthetic": synthetic_source,
            "trace": (
                f"{trace_source} (no forecast model in the saved sweep; the historical "
                "parallel dispatcher did not enforce DRR quanta)"
            ),
            "paired": (
                f"{paired_source} (forecast training was in-sample on each entire evaluation batch)"
            ),
            "milp": f"{milp_source} (20-request reference)",
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "results/submitted_paper_evidence.json")
    output = parser.parse_args().output
    output.write_text(
        json.dumps(build_evidence(), indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(f"Wrote {output}")


if __name__ == "__main__":
    main()
