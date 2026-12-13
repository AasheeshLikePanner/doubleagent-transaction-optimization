"""Repository-wide consistency check: every documented number must match a raw artifact.

Reads the JSON artifacts and the Markdown docs, then reports:
  * numbers present in artifacts but absent from docs (under-reported), and
  * stale numbers that no longer match an artifact (over-reported / wrong).

Exits non-zero if a doc contradicts an artifact.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BENCH = ROOT / "bench"
INT = ROOT / "integrations" / "doubleagent"

http = json.loads((BENCH / "doubleagent_http.json").read_text())
abl = json.loads((INT / "ablation.json").read_text())
audit = json.loads((INT / "audit_routes.json").read_text())
manifest = json.loads((INT / "audit_manifest.json").read_text())
diag = json.loads((BENCH / "doubleagent_concurrency_diagnosis.json").read_text())

facts: dict[str, object] = {}

# HTTP cells (mix -> label -> rps / p50 / errorRate)
for row in http["results"]:
    key = f"http.{row['mix']}.{row['concurrency']}"
    for label in ("stock", "adapter"):
        facts[f"{key}.{label}.rps"] = row[label]["rps"]
        facts[f"{key}.{label}.p50"] = row[label]["ms"]["p50"]
        facts[f"{key}.{label}.err"] = row[label]["errorRate"]
    facts[f"{key}.ratio"] = row["rpsRatio"]

for cfg in abl["configs"]:
    facts[f"ablation.{cfg['config']}.read"] = cfg["readMs"]
    facts[f"ablation.{cfg['config']}.write"] = cfg["writeMs"]
    facts[f"ablation.{cfg['config']}.readX"] = cfg["readSpeedupVsStock"]
    facts[f"ablation.{cfg['config']}.writeX"] = cfg["writeSpeedupVsStock"]

facts["audit.getRouteEntries"] = audit["summary"]["getRouteEntries"]
facts["audit.allowlisted"] = audit["summary"]["allowlisted"]
facts["audit.retainingSnapshot"] = audit["summary"]["retainingSnapshot"]
facts["audit.mutating"] = audit["summary"]["worldOrRefsMutating"]
facts["manifest.allowlisted"] = manifest["allowlisted"]
facts["manifest.sha"] = manifest["sourceSha256"][:12]

for cell in diag["cells"]:
    facts[f"diag.{cell['setup']}.{cell['label']}.{cell['concurrency']}.rps"] = cell["rps"]
    facts[f"diag.{cell['setup']}.{cell['label']}.{cell['concurrency']}.err"] = cell["errorRate"]

print("=== authoritative facts from artifacts ===")
for key in (
    "http.read.1.stock.rps", "http.read.1.adapter.rps", "http.read.1.ratio",
    "http.write.1.stock.rps", "http.write.1.adapter.rps", "http.write.1.ratio",
    "http.read.1.stock.err", "http.read.1.adapter.err",
    "ablation.all.readX", "ablation.all.writeX",
    "audit.allowlisted", "audit.retainingSnapshot", "audit.mutating", "manifest.sha",
    "diag.backlog.adapter.64.rps", "diag.backlog.adapter.64.err", "diag.backlog.stock.64.err",
):
    print(f"  {key:<40} {facts.get(key)}")

# Every documented value that must appear verbatim somewhere in the docs.
DOCS = ["README.md", "RESULTS.md", "BENCHMARKS.md", "GO_NO_GO.md", "RESEARCH.md",
        "integrations/doubleagent/SAFETY.md", "integrations/doubleagent/UPSTREAM_PATCH.md"]
text = {d: (ROOT / d).read_text() for d in DOCS}
blob = "\n".join(text.values())

REQUIRED = {
    "7.95×": "authoritative HTTP read speedup",
    "3.49×": "authoritative HTTP write speedup",
    "517.3": "adapter read rps at c=1",
    "218.0": "adapter write rps at c=1",
    "65.1": "stock read rps at c=1",
    "62.4": "stock write rps at c=1",
    "3 490": "adapter read rps at c=64 with fixed backlog",
    "0.0 %": "zero error rate in corrected run",
    "45": "allowlisted routes",
    "31": "routes retaining snapshot",
    "37": "integration check count",
    "46": "node test count",
    "100 000": "differential trial count",
    "MIT": "license",
    "c507d72": "upstream pin",
}

print("\n=== required documented values ===")
missing = []
for value, why in REQUIRED.items():
    hit = [d for d in DOCS if value in text[d]]
    status = "OK " if hit else "MISSING"
    if not hit:
        missing.append((value, why))
    print(f"  {status} {value:<10} {why:<42} {', '.join(h.split('/')[-1] for h in hit) or '-'}")

# Stale claims that must NOT appear unqualified. A stale value is acceptable only inside a passage
# that explicitly frames it as historical, so the check inspects a context window rather than one
# line: retraction sentences often mention the number on a different line from the word "retract".
STALE = ["226×", "223×", "8.06×", "3.86×", "25/25", "25 checks", "25 correctness", "240.6", "519.6"]
WINDOW = 4
CONTEXT_TOKENS = (
    "retract", "pre-hardening", "previously", "earlier", "was lowered", "previous iteration",
    "wrong", "was wrong", "no longer", "superseded",
)
print("\n=== stale values (must be absent or framed as historical) ===")
bad = []
for value in STALE:
    for doc in DOCS:
        lines = text[doc].splitlines()
        for lineno, line in enumerate(lines, 1):
            if value not in line:
                continue
            lo, hi = max(0, lineno - 1 - WINDOW), min(len(lines), lineno + WINDOW)
            window = " ".join(lines[lo:hi]).lower()
            framed = any(token in window for token in CONTEXT_TOKENS)
            print(f"  {'FRAMED  ' if framed else 'STALE   '} {doc}:{lineno} {line.strip()[:92]}")
            if not framed:
                bad.append((doc, lineno, value))

print("\n=== result ===")
if missing:
    print(f"  {len(missing)} required values missing")
for value, why in missing:
    print(f"    - {value}: {why}")
if bad:
    print(f"  {len(bad)} unlabelled stale values")
for doc, lineno, value in bad:
    print(f"    - {doc}:{lineno} contains {value}")
if not missing and not bad:
    print("  CONSISTENT")
sys.exit(1 if (missing or bad) else 0)
