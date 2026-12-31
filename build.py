from hashlib import sha256
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parent
dist = root / "dist"
manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
entries = {
    name: (root / name).read_bytes()
    for name in ("main.js", "backend.js", "README.md")
}
core_import = b"require('./sync-core.cjs')"
if entries["main.js"].count(core_import) != 1:
    raise ValueError("Expected one sync core import in the renderer entry")
core = (root / "sync-core.cjs").read_bytes()
entries["main.js"] = entries["main.js"].replace(
    core_import,
    b"(() => {\nconst module = { exports: {} };\n" + core + b"\nreturn module.exports;\n})()",
)
manifest["integrity"] = {
    name: sha256(entries[name]).hexdigest()
    for name in (manifest["main"], manifest["backend"]["entry"])
}
entries["manifest.json"] = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode()
plugin_id = manifest["id"]
build_id = sha256(b"".join(entries.values())).hexdigest()[:16]
directory = f'{manifest["version"]}-{build_id}'
staging = dist / directory
staging.mkdir(parents=True, exist_ok=True)
for name, data in entries.items():
    (staging / name).write_bytes(data)

pointer = {"formatVersion": 1, "id": plugin_id, "buildId": build_id, "directory": directory}
(dist / f"tau-build-{plugin_id}.json").write_text(
    json.dumps(pointer, indent=2) + "\n", encoding="utf-8"
)
archive = dist / f'{plugin_id}-{manifest["version"]}.zip'
with ZipFile(archive, "w") as package:
    for name, data in entries.items():
        info = ZipInfo(f"{plugin_id}/{name}", date_time=(2026, 1, 1, 0, 0, 0))
        package.writestr(info, data, compress_type=ZIP_DEFLATED)

print(archive)
