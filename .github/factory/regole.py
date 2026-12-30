"""Le regole che il progetto ha imparato dai propri errori. Si leggono dal ramo base: un lavoro non può cambiarle."""
import argparse
import re
from pathlib import Path

import common
from common import git

FILE = ".github/factory/regole.md"
HEAD = "# Regole imparate\n\nNate da problemi che si sono ripetuti e approvate da una persona, con `/factory:learn`.\n"


def parse(text):
    return re.findall(r"^\d+\. (.+)$", text, re.M)


def render(rules):
    return HEAD + "".join(f"\n{number}. {rule}" for number, rule in enumerate(rules, 1)) + "\n"


def load(root, ref=None):
    shown = git("show", f"{ref or common.base_ref(root)}:{FILE}", cwd=root, check=False)
    return parse(shown.stdout) if shown.returncode == 0 else []


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    rules = load(Path.cwd())
    print("\n".join(f"{number}. {rule}" for number, rule in enumerate(rules, 1)) or "nessuna regola imparata")
    return 0


if __name__ == "__main__":
    common.cli(main)
