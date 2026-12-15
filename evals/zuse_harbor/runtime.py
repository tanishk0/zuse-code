"""Prepare the pinned Linux tool runtime on the controller, without modifying task images."""
import hashlib
import json
import shutil
import subprocess
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / "evals" / ".cache"
NODE_VERSION = "22.19.0"
BINARIES = {
    "rg": ("https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz",
           "1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599"),
    "fd": ("https://github.com/sharkdp/fd/releases/download/v10.3.0/fd-v10.3.0-x86_64-unknown-linux-musl.tar.gz",
           "2b6bfaae8c48f12050813c2ffe1884c61ea26e750d803df9c9114550a314cd14"),
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def prepare_runtime() -> Path:
    """Linux x64/glibc v1. Both tools and their dependency tree are locked."""
    CACHE.mkdir(parents=True, exist_ok=True)
    inputs = {name: ROOT / "docker/sandbox" / name for name in ("package.json", "package-lock.json")}
    for name in ("docker/sandbox/eval-executor.ts", "docker/sandbox/shell.ts", "docker/sandbox/proxy.ts",
                 "src/sandbox/shell.ts", "src/sandbox/helper.ts"):
        inputs[name] = ROOT / name
    fingerprint = hashlib.sha256((NODE_VERSION + json.dumps(BINARIES, sort_keys=True) +
                                  "".join(name + sha256(p) for name, p in inputs.items())).encode()).hexdigest()
    archive = CACHE / f"runtime-{fingerprint}.tar.gz"
    if archive.exists():
        return archive
    folder = CACHE / f"runtime-{fingerprint}"
    folder.mkdir(exist_ok=True)
    node_name = f"node-v{NODE_VERSION}-linux-x64"
    node_archive = CACHE / f"{node_name}.tar.xz"
    base = f"https://nodejs.org/dist/v{NODE_VERSION}/"
    with urllib.request.urlopen(base + "SHASUMS256.txt", timeout=60) as response:
        checksums = response.read().decode()
    expected = next(line.split()[0] for line in checksums.splitlines() if line.endswith(node_archive.name))
    if not node_archive.exists():
        urllib.request.urlretrieve(base + node_archive.name, node_archive)
    if sha256(node_archive) != expected:
        raise RuntimeError("Node archive checksum mismatch.")
    with tarfile.open(node_archive) as source:
        member = source.extractfile(f"{node_name}/bin/node")
        if member is None:
            raise RuntimeError("Node executable missing.")
        (folder / "node").write_bytes(member.read())
    for name, source in inputs.items():
        (folder / name).parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(source, folder / name)
    (folder / "bin").mkdir(exist_ok=True)
    for executable, (url, checksum) in BINARIES.items():
        download = CACHE / url.rsplit("/", 1)[-1]
        if not download.exists():
            urllib.request.urlretrieve(url, download)
        if sha256(download) != checksum:
            raise RuntimeError(f"{executable} archive checksum mismatch.")
        with tarfile.open(download) as source:
            entry = next(member for member in source.getmembers() if member.isfile() and member.name.endswith("/" + executable))
            (folder / "bin" / executable).write_bytes(source.extractfile(entry).read())
    npm = shutil.which("npm.cmd") or shutil.which("npm")
    if not npm:
        raise RuntimeError("npm is required to prepare the tool runtime.")
    subprocess.run([npm, "ci", "--omit=dev", "--ignore-scripts", "--os=linux", "--cpu=x64", "--libc=glibc"],
                   cwd=folder, check=True)
    with tarfile.open(archive, "w:gz", dereference=True) as target:
        for child in folder.iterdir():
            def normalize(info):
                if info.name == "node" or info.name.startswith("bin/"):
                    info.mode = 0o755
                return info
            target.add(child, arcname=child.name, filter=normalize)
    (archive.with_suffix(".json")).write_text(json.dumps({"sha256": sha256(archive),
        "node": NODE_VERSION, "node_archive_sha256": expected, "platform": "linux-x64-glibc",
        "pi": "1.8.0", "search_binaries": BINARIES, "inputs_sha256": fingerprint}, indent=2), encoding="utf-8")
    return archive
