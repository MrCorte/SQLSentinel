"""Chiamate a GitHub CLI."""
import subprocess

from common import FactoryError


def client(root):
    def gh(*args):
        try:
            result = subprocess.run(["gh", *args], cwd=root, stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8")
        except FileNotFoundError as error:
            raise FactoryError("manca il programma gh (GitHub CLI)") from error
        if result.returncode:
            raise FactoryError(f"gh {' '.join(args[:2])}: {result.stderr.strip()}")
        return result.stdout
    return gh
