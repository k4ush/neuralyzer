"""Synthetic comparison only. The Blood executable does not use Python."""

import subprocess
import os
import time
import statistics
import pathlib
import sys

root = pathlib.Path(sys.argv[1]).resolve()
samples = [
    "My name is Jane Example. My email is jane@example.org.",
    "Patient Sarah Johnson, MRN 4872910, phone 415-555-0123.",
    "Routing: 123456789 account: 12345678. Balance $425.20.",
    "Suggest a balanced investment portfolio.",
    "Compare an HSA with an FSA.",
    "What is the difference between HDL and LDL?",
    "Explain how to create a Python list.",
    "I work for Arbor Lantern Labs in Riverton.",
    "📝 Call José Rivera at 202-555-0142.",
    "DOB: 03/15/1985. Member ID: ZK418275.",
    "Email: joe+demo@example.test; total $32.50.",
    "Treatment options for a sore throat?",
]
long = (
    "This is an ordinary line of synthetic medical text. " * 20
    + "Contact Jane Smith at jane@example.org."
)
reference = None
for engine in ["cpu", "gpu", "mlx"]:
    t = time.monotonic()
    cmd = (
        [".local/detect", ".local/privacy-filter-nemotron-q8.gguf"]
        if engine != "mlx"
        else [
            str(root / ".venv/bin/python"),
            "-u",
            "-c",
            """import sys
from openmed.mlx.inference import PrivacyFilterMLXPipeline
model=PrivacyFilterMLXPipeline('.local/model')
for line in sys.stdin:
 text=line.rstrip('\\n')
 for ent in reversed(model(text)):
  text=text[:ent['start']]+'[REDACTED]'+text[ent['end']:]
 print(text)""",
        ]
    )
    with subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        cwd=root if engine == "mlx" else ".",
        env=dict(
            os.environ,
            PF_DEVICE=engine,
            HF_HUB_OFFLINE="1",
            TIKTOKEN_CACHE_DIR=str(root / ".local/tokenizer"),
        ),
    ) as p:

        def run(line):
            start = time.monotonic()
            p.stdin.write(line + "\n")
            p.stdin.flush()
            out = p.stdout.readline()
            if not out:
                raise RuntimeError("No model output")
            return (time.monotonic() - start) * 1000, out.rstrip()

        run(samples[0])
        print(engine, "launch+first ms", round(1000 * (time.monotonic() - t)))
        outputs = [run(x)[1] for x in samples]
        if reference is None:
            reference = outputs
        elif outputs != reference:
            raise RuntimeError("Different short sample redactions")
        for i, s in enumerate(outputs):
            if s != samples[i]:
                print(i, s)
        times = [run(x)[0] for i in range(5) for x in samples]
        large = [run(long) for _ in range(6)]
        expected = long.split("Contact")[0] + "Contact [REDACTED] [REDACTED] at [REDACTED]."
        if any(output != expected for _, output in large):
            raise RuntimeError("Incomplete or unexpected long sample redaction")
        print(
            "n",
            len(times),
            "median",
            round(statistics.median(times), 1),
            "p95",
            round(sorted(times)[56], 1),
            "long",
            len(long),
            round(statistics.median(x[0] for x in large[1:]), 1),
            large[-1][1][-60:],
            "rss KiB",
            subprocess.check_output(["ps", "-o", "rss=", "-p", str(p.pid)])
            .decode()
            .strip(),
        )
        p.stdin.close()
        if p.wait():
            raise RuntimeError("Detector failed")
