"""Check that current README and BENCHMARKS HTTP rows match the retained JSON."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[2]
data = json.loads((root / "bench/doubleagent_http.json").read_text())
for name in ("README.md", "BENCHMARKS.md", "RESULTS.md"):
    doc = (root / name).read_text()
    for row in data["results"]:
        label = {"read": "Reads", "write": "Writes"}.get(row["mix"], row["mix"] + " read/write")
        expected = (
            f"| {label} | {row['stock']['rps']:.1f} | {row['adapter']['rps']:.1f} | "
            f"{row['rpsRatio']:.2f}× | {row['stock']['ms']['p50']:.2f} → {row['adapter']['ms']['p50']:.2f} ms |"
        )
        if expected not in doc:
            raise SystemExit(f"{name}: missing measured row: {expected}")
print("Current HTTP tables agree with raw JSON.")
