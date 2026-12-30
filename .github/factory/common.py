"""Parti condivise dagli script della factory: configurazione, git, comandi, stato."""
import fnmatch
import json
import os
import re
import shlex
import signal
import subprocess
import sys
from dataclasses import dataclass, field, fields
from pathlib import Path

if sys.version_info < (3, 11):
    sys.exit(f"ERRORE: serve Python 3.11 o successivo, questo è {sys.version.split()[0]}")
import tomllib  # noqa: E402

TIMEOUT = 124
LEVELS = ["basso", "medio", "alto"]
AUTO = ["mai", "basso", "medio", "tutti"]
DOC_ENDINGS = (".md", ".rst", ".adoc")
AGENT_FILES = ("claude.md", "claude.local.md", "agents.md", "gemini.md")
PROTECTED = ("factory.toml", ".github/", ".claude/", ".claude-plugin/")


class FactoryError(Exception):
    """Qualcosa impedisce di dare un giudizio. Diverso da un lavoro rifiutato."""


@dataclass
class Config:
    base: str
    test_uno: str
    controlli: list
    cartelle_test: list
    prepara: str = ""
    misura: str = ""
    miglioramento_minimo: float = 5.0
    ripetizioni: int = 10
    rischio_alto: list = field(default_factory=list)
    max_giri: int = 3
    max_righe: int = 400
    lavori_paralleli: int = 1
    merge_automatico: str = "tutti"
    controlli_ci: list = field(default_factory=list)
    attesa: int = 1800
    container_domini: list = field(default_factory=list)
    container_pacchetti: list = field(default_factory=list)


@dataclass
class Change:
    path: str
    added: int
    removed: int
    binary: bool = False


def parse_config(text):
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as error:
        raise FactoryError(f"factory.toml non è TOML valido: {error}") from error
    known = {f.name: f for f in fields(Config)}
    if unknown := sorted(set(data) - set(known)):
        raise FactoryError(f"factory.toml: voci sconosciute: {', '.join(unknown)}")
    if missing := [n for n in ("base", "test_uno", "controlli", "cartelle_test") if n not in data]:
        raise FactoryError(f"factory.toml: mancano {', '.join(missing)}")
    for name, value in data.items():
        kind = known[name].type
        good = {
            str: lambda v: isinstance(v, str),
            list: lambda v: isinstance(v, list) and all(isinstance(x, str) and x for x in v),
            int: lambda v: type(v) is int and v > 0,
            float: lambda v: type(v) in (int, float) and v > 0,
        }[kind](value)
        if not good:
            raise FactoryError(f"factory.toml: valore non valido per {name}")
    cfg = Config(**data)
    if not cfg.base:
        raise FactoryError("factory.toml: base è vuoto")
    if "{file}" not in cfg.test_uno or (cfg.misura and "{file}" not in cfg.misura):
        raise FactoryError("factory.toml: test_uno e misura devono contenere {file}")
    if not cfg.controlli or not cfg.cartelle_test:
        raise FactoryError("factory.toml: controlli e cartelle_test non possono essere vuoti")
    # Finiscono nella costruzione del container: solo nomi interi, niente caratteri speciali.
    if bad := [d for d in cfg.container_domini if not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+", d)]:
        raise FactoryError(f"factory.toml: container_domini vuole nomi interi, senza * né https://: {', '.join(bad)}")
    if bad := [p for p in cfg.container_pacchetti if not re.fullmatch(r"[a-z0-9][a-z0-9.+-]*", p)]:
        raise FactoryError(f"factory.toml: container_pacchetti non validi: {', '.join(bad)}")
    if cfg.merge_automatico not in AUTO:
        raise FactoryError(f"factory.toml: merge_automatico deve essere uno tra {', '.join(AUTO)}")
    return cfg


def clean_env():
    # Dentro un hook git queste variabili farebbero lavorare git sul repository sbagliato.
    return {k: v for k, v in os.environ.items() if not k.startswith("GIT_") or k.startswith("GIT_CONFIG")}


def git(*args, cwd, check=True):
    result = subprocess.run(["git", *args], cwd=cwd, env=clean_env(), capture_output=True,
                            text=True, encoding="utf-8", errors="replace")
    if check and result.returncode:
        raise FactoryError(f"git {args[0]}: {result.stderr.strip() or result.stdout.strip()}")
    return result.stdout.rstrip("\n") if check else result


def run_shell(command, cwd, timeout):
    """Esegue un comando di factory.toml. Restituisce (codice, output)."""
    group = {} if os.name == "nt" else {"start_new_session": True}
    process = subprocess.Popen(command, cwd=cwd, shell=True, env=clean_env(), stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **group)
    try:
        output, _ = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(process.pid)], capture_output=True)
        else:
            os.killpg(process.pid, signal.SIGKILL)
        output, _ = process.communicate()
        return TIMEOUT, output.decode("utf-8", "replace") + f"\ntempo scaduto dopo {timeout} secondi"
    return process.returncode, output.decode("utf-8", "replace")


def with_file(command, name):
    if os.name == "nt":
        if set(name) & set('"%&|<>^!'):
            raise FactoryError(f"nome di file non utilizzabile su Windows: {name}")
        return command.replace("{file}", f'"{name}"')
    return command.replace("{file}", shlex.quote(name))


def base_ref(root, base=None):
    if base:
        candidates = [base]
    else:
        head = git("symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD", cwd=root, check=False).stdout.strip()
        candidates = [head] if head else ["origin/main", "origin/master", "main", "master"]
    for ref in candidates:
        if git("rev-parse", "-q", "--verify", f"{ref}^{{commit}}", cwd=root, check=False).returncode == 0:
            return ref
    raise FactoryError(f"ramo base non trovato: {', '.join(candidates)}")


def trusted_config(root, base=None):
    """Legge le regole dal ramo base: un lavoro non può allentare i propri controlli."""
    ref = base_ref(root, base)
    shown = git("show", f"{ref}:factory.toml", cwd=root, check=False)
    if shown.returncode:
        raise FactoryError(f"factory.toml manca sul ramo {ref}: lancia prima /factory:init e fai il merge")
    cfg = parse_config(shown.stdout)
    if ref not in (cfg.base, f"origin/{cfg.base}"):
        raise FactoryError(f"factory.toml indica base = {cfg.base}, ma è stato letto da {ref}")
    return cfg, ref


def merge_base(root, ref):
    return git("merge-base", ref, "HEAD", cwd=root)


def changes(root, ref):
    raw = git("diff", "--numstat", "--no-renames", "-z", merge_base(root, ref), "HEAD", cwd=root)
    result = []
    for entry in filter(None, raw.split("\0")):
        added, removed, path = entry.split("\t", 2)
        binary = added == "-"
        result.append(Change(path, 0 if binary else int(added), 0 if binary else int(removed), binary))
    if not result:
        raise FactoryError("nessuna modifica rispetto al ramo base")
    return result


def matches(path, patterns):
    path = path.lower()
    return any(path.startswith(p.lower()) if p.endswith("/") else fnmatch.fnmatchcase(path, p.lower())
               for p in patterns)


def is_agent_file(path):
    return path.lower().rsplit("/", 1)[-1] in AGENT_FILES


def is_protected(path):
    return matches(path, PROTECTED)


def is_doc(path):
    return path.lower().endswith(DOC_ENDINGS) and not is_agent_file(path) and not is_protected(path)


def tail(text, lines=20):
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)  # i colori del terminale sono illeggibili nella scheda
    return "\n".join(text.strip().splitlines()[-lines:])


def state_dir(root):
    # Dentro la cartella git del worktree: non sporca il progetto e sparisce con lui.
    path = Path(root, git("rev-parse", "--git-path", "factory", cwd=root))
    path.mkdir(parents=True, exist_ok=True)
    return path


def save_state(root, name, data):
    (state_dir(root) / f"{name}.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def load_state(root, name):
    path = state_dir(root) / f"{name}.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


def home():
    path = Path(os.environ.get("CODE_FACTORY_HOME") or Path.home() / ".code-factory")
    path.mkdir(parents=True, exist_ok=True)
    return path


def project(root):
    """Nome del progetto, uguale in tutti i suoi worktree."""
    return main_worktree(root).name


def main_worktree(root):
    first = git("worktree", "list", "--porcelain", cwd=root).splitlines()[0]
    return Path(first.removeprefix("worktree "))


def _stop_file(name):
    return home() / (f"stop-{name}" if name else "stop")


def stop(reason, name=None):
    _stop_file(name).write_text(reason, encoding="utf-8")


def resume(name=None):
    _stop_file(name).unlink(missing_ok=True)


def stopped(name):
    for path in (_stop_file(None), _stop_file(name)):
        if path.exists():
            return path.read_text(encoding="utf-8")
    return None


def cli(main):
    """0 ok, 1 rifiutato, 2 impossibile giudicare. -C <cartella>, per primo, come in git."""
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    try:
        if sys.argv[1:2] == ["-C"]:
            try:
                os.chdir(sys.argv[2])
            except (IndexError, OSError) as error:
                raise FactoryError("la cartella dopo -C non esiste") from error
            del sys.argv[1:3]
        sys.exit(main())
    except FactoryError as error:
        print(f"ERRORE: {error}", file=sys.stderr)
        sys.exit(2)
