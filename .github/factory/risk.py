"""Classifica una modifica in basso, medio o alto rischio in base ai file toccati."""
import argparse
import json
from pathlib import Path

import common

DEPENDENCIES = (
    "requirements*.txt", "constraints*.txt", "pyproject.toml", "setup.py", "setup.cfg", "pipfile", "*.lock",
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", ".npmrc", "go.mod", "go.sum",
    "cargo.toml", "gemfile", "*.csproj", "packages.config", "pom.xml", "build.gradle*",
)


def assess(cfg, changed):
    reasons = []
    for change in changed:
        path, name = change.path, change.path.rsplit("/", 1)[-1]
        if common.matches(path, cfg.rischio_alto):
            reasons.append(f"{path}: cartella sensibile")
        elif common.is_protected(path):
            reasons.append(f"{path}: regole o CI")
        elif common.is_agent_file(path):
            reasons.append(f"{path}: istruzioni per gli agenti")
        elif common.matches(name, DEPENDENCIES):
            reasons.append(f"{path}: dipendenze")
        elif change.binary:
            reasons.append(f"{path}: file binario, non leggibile in revisione")
        elif change.removed and common.matches(path, cfg.cartelle_test):
            reasons.append(f"{path}: righe di test rimosse o cambiate")
    lines = sum(c.added + c.removed for c in changed)
    if lines > cfg.max_righe:
        reasons.append(f"{lines} righe, il massimo è {cfg.max_righe}")
    if reasons:
        level = "alto"
    else:
        level = "basso" if all(common.is_doc(c.path) for c in changed) else "medio"
    return {"livello": level, "motivi": reasons, "righe": lines, "file": len(changed)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base")
    args = parser.parse_args()
    cfg, ref = common.trusted_config(Path.cwd(), args.base)
    print(json.dumps(assess(cfg, common.changes(Path.cwd(), ref)), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    common.cli(main)
