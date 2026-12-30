"""Verifica che una modifica faccia ciò che promette: rosso sul codice vecchio, verde sul nuovo."""
import argparse
import math
import statistics
import tempfile
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

import common
from common import FactoryError, git

KINDS = ("bug", "funzione", "prestazioni", "riordino", "documentazione")


class Refused(Exception):
    def __init__(self, reason, detail=""):
        super().__init__(reason)
        self.reason, self.detail = reason, detail


def check_name(cfg, name):
    name = name.replace("\\", "/")
    pure = PurePosixPath(name)
    if name.startswith("-") or pure.is_absolute() or ".." in pure.parts:
        raise FactoryError(f"percorso non valido: {name}")
    if not common.matches(name, cfg.cartelle_test):
        raise FactoryError(f"{name} non è in una cartella di test")
    return name


def _check_file(root, cfg, changed, name):
    if not name:
        raise FactoryError("serve il file di test o di misura (--file)")
    name = check_name(cfg, name)
    if name not in {c.path for c in changed} or not (Path(root) / name).is_file():
        raise FactoryError(f"{name} non è stato aggiunto o modificato in questo ramo")
    return name


@contextmanager
def _old_code(root, cfg, base, changed):
    """Il codice di prima, con i test di adesso."""
    with tempfile.TemporaryDirectory(prefix="factory-", ignore_cleanup_errors=True) as folder:
        old = Path(folder) / "prima"
        git("worktree", "add", "-q", "--detach", str(old), base, cwd=root)
        try:
            tests = [c.path for c in changed
                     if common.matches(c.path, cfg.cartelle_test) and (Path(root) / c.path).exists()]
            head = git("rev-parse", "HEAD", cwd=root)
            git("--literal-pathspecs", "checkout", head, "--", *tests, cwd=old)
            prepare(cfg, old)
            yield old
        finally:
            git("worktree", "remove", "--force", str(old), cwd=root)


def prepare(cfg, path):
    if cfg.prepara:
        code, output = common.run_shell(cfg.prepara, path, cfg.attesa)
        if code:
            raise FactoryError(f"prepara è fallito (codice {code}):\n{common.tail(output)}")


def execute(cfg, command, path):
    code, output = common.run_shell(command, path, cfg.attesa)
    if code == common.TIMEOUT:
        raise Refused("tempo scaduto durante la prova", common.tail(output))
    return code, output


def _checks(root, cfg):
    for command in cfg.controlli:
        code, output = execute(cfg, command, root)
        if code:
            raise Refused(f"i controlli del progetto falliscono: {command}", common.tail(output))


def _red_green(root, cfg, base, changed, name):
    command = common.with_file(cfg.test_uno, name)
    with _old_code(root, cfg, base, changed) as old:
        before, before_output = execute(cfg, command, old)
    if before == 0:
        raise Refused("il test passa anche senza la modifica", common.tail(before_output))
    prepare(cfg, root)
    after, after_output = execute(cfg, command, root)
    if after:
        raise Refused("il test fallisce ancora", common.tail(after_output))
    _checks(root, cfg)
    return {"prima": common.tail(before_output), "dopo": common.tail(after_output)}


def measure(cfg, command, path):
    code, output = execute(cfg, command, path)
    try:
        value = float(output.strip().splitlines()[-1])
    except (IndexError, ValueError):
        value = math.nan
    if code or not math.isfinite(value) or value <= 0:
        raise Refused("la misura deve stampare un numero positivo nell'ultima riga", common.tail(output))
    return value


def _faster(root, cfg, base, changed, name):
    if not cfg.misura:
        raise FactoryError("factory.toml: manca misura, necessaria per i lavori sulle prestazioni")
    command = common.with_file(cfg.misura, name)
    with _old_code(root, cfg, base, changed) as old:
        prepare(cfg, root)
        # Alternate: un rallentamento passeggero del computer pesa su entrambe.
        pairs = [(measure(cfg, command, old), measure(cfg, command, root)) for _ in range(cfg.ripetizioni)]
    before, after = (statistics.median(column) for column in zip(*pairs))
    gain = round((before - after) / before * 100, 1)
    if gain < cfg.miglioramento_minimo:
        raise Refused("nessun miglioramento misurabile",
                      f"prima {before:g}, dopo {after:g} ({gain:g}%, minimo {cfg.miglioramento_minimo:g}%)")
    _checks(root, cfg)
    return {"prima": f"{before:g}", "dopo": f"{after:g}", "miglioramento": gain}


def _judge(root, cfg, base, changed, kind, name):
    if kind == "documentazione":
        if other := [c.path for c in changed if not common.is_doc(c.path)]:
            raise Refused("sono cambiati file che non sono documentazione", "\n".join(other))
        return {}
    if kind == "riordino":
        if tests := [c.path for c in changed if common.matches(c.path, cfg.cartelle_test)]:
            raise Refused("un riordino non può cambiare i test", "\n".join(tests))
        prepare(cfg, root)
        _checks(root, cfg)
        return {}
    name = _check_file(root, cfg, changed, name)
    judge = _faster if kind == "prestazioni" else _red_green
    return {"file": name, **judge(root, cfg, base, changed, name)}


def prove(root, kind, file=None, base=None):
    root = Path(git("rev-parse", "--show-toplevel", cwd=root))
    if kind not in KINDS:
        raise FactoryError(f"tipo sconosciuto: {kind}")
    if git("status", "--porcelain", cwd=root):
        raise FactoryError("ci sono modifiche fuori dal commit: la prova vale solo per un commit preciso")
    cfg, ref = common.trusted_config(root, base)
    changed = common.changes(root, ref)
    old = common.merge_base(root, ref)
    result = {"ok": True, "tipo": kind, "commit": git("rev-parse", "HEAD", cwd=root), "base": old}
    try:
        result |= _judge(root, cfg, old, changed, kind, file)
    except Refused as refused:
        result |= {"ok": False, "motivo": refused.reason, "dettaglio": refused.detail}
    if result["ok"] and git("status", "--porcelain", cwd=root):
        result |= {"ok": False, "motivo": "i controlli hanno modificato file del progetto",
                   "dettaglio": git("status", "--porcelain", cwd=root)}
    common.save_state(root, "prova", result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tipo", required=True, choices=KINDS)
    parser.add_argument("--file")
    parser.add_argument("--base", help="ramo da cui leggere le regole, per esempio origin/main")
    args = parser.parse_args()
    result = prove(Path.cwd(), args.tipo, args.file, args.base)
    if result["ok"]:
        print(f"PROVATO: {result['commit'][:10]}")
        return 0
    print(f"RIFIUTATO: {result['motivo']}\n{result['dettaglio']}")
    return 1


if __name__ == "__main__":
    common.cli(main)
