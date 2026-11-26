"""Build a portable Windows x64 ZIP from the reviewed product and installed dependencies."""
import argparse
import hashlib
from pathlib import Path
import zipfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--node-dir", type=Path, required=True, help="Official extracted Windows x64 Node 24.19.0 distribution")
parser.add_argument("--out", type=Path, required=True)
args = parser.parse_args()
dependencies = root / "Act/impl/node_modules"
assert (dependencies / "@earendil-works/pi-coding-agent/package.json").is_file(), "Install the locked Act production dependencies first"
page = root / "desktop-lab/demo/工作台.html"
assert hashlib.sha256(page.read_bytes()).hexdigest() == "9edcdd5eb1fc1e7ac16b86515a44a38096864f3b84e48a47676e3f4628f6fe61"
entries = {}
def add_file(source, dest):
    if not source.is_file():
        raise FileNotFoundError(source)
    if dest in entries:
        raise ValueError("Duplicate member " + dest)
    entries[dest] = source

def add(path):
    source = root / path
    if source.is_dir():
        for child in sorted(source.rglob("*")):
            if child.is_file():
                add_file(child, child.relative_to(root).as_posix())
    else:
        add_file(source, path)

for name in ["start.cmd", "README.md", "tools/launch.mjs", "desktop-lab/demo/工作台.html",
             "desktop-lab/service/act-host.mjs", "desktop-lab/service/act-data-owner.mjs",
             "desktop-lab/src/demo/superagent", "desktop-lab/THIRD_PARTY_NOTICES.md", "desktop-lab/licenses",
             "Act/impl/package.json", "Act/impl/packages", "Act/impl/tests/helpers"]:
    add(name)
for child in sorted(dependencies.iterdir()):
    if child.name.startswith(".") or child.name == "@types":
        continue
    add(child.relative_to(root).as_posix())
add_file(args.node_dir / "node.exe", "runtime/node.exe")
add_file(args.node_dir / "LICENSE", "runtime/LICENSE")
out = args.out.resolve()
out.mkdir(exist_ok=True, parents=True)
target = out / "SuperAgentPi-v0.1.0-windows-x64.zip"
with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=5) as archive:
    for name, path in sorted(entries.items()):
        archive.write(path, name)
(out / "SHA256SUMS.txt").write_bytes((hashlib.sha256(target.read_bytes()).hexdigest() + "  " + target.name + "\n").encode("ascii"))
print(f"{target.name}: {target.stat().st_size:,} bytes, {len(entries):,} files")
