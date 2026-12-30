"""Nella CI: ripete la prova dichiarata nella scheda di una PR della factory."""
import json
import os
import re
from pathlib import Path

import common
import risk
from common import FactoryError
from prove import prove

MARKER = re.compile(r"<!-- factory: (\{.*?\}) -->")


def marker(proof):
    data = json.dumps({"tipo": proof["tipo"], "file": proof.get("file")}, ensure_ascii=False)
    return f"<!-- factory: {data.replace('>', chr(92) + 'u003e')} -->"


def read_marker(body):
    found = MARKER.search(body or "")
    if not found:
        raise FactoryError("la PR è della factory ma non ha una scheda valida")
    return json.loads(found[1])


def check(root, event_path):
    pr = json.loads(Path(event_path).read_text(encoding="utf-8"))["pull_request"]
    branch = pr["head"]["ref"]
    if not re.match(r"factory/\d+-", branch):
        print(f"{branch} non è un lavoro della factory: niente da controllare")
        return 0
    base = pr["base"]["ref"]
    ref = f"origin/{base}"
    declared = read_marker(pr["body"])
    cfg, ref = common.trusted_config(root, ref)
    print(json.dumps(risk.assess(cfg, common.changes(root, ref)), ensure_ascii=False, indent=2))
    result = prove(root, declared["tipo"], declared["file"], ref)
    print("PROVATO" if result["ok"] else f"RIFIUTATO: {result['motivo']}\n{result['dettaglio']}")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    common.cli(lambda: check(Path.cwd(), os.environ["GITHUB_EVENT_PATH"]))
