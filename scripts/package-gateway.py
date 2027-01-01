"""Build the executable release archive from the checked-out, qualified inputs."""
import hashlib
import json
from pathlib import Path
import re
import sys
import zipfile

root = Path(__file__).resolve().parents[1]
version, gateway, ingress, output = sys.argv[1:]
template = (root / "docker-compose.ingress.yml").read_text()
files = {
    "__main__.py": (root / "scripts/gateway-host.py").read_bytes(),
    "gateway.yml": (root / "docker-compose.data-plane.yml").read_text(),
    "ingress.yml": template,
}
for name in ("nginx.conf.template", "server-header.js"):
    data = (root / "config/ingress" / name).read_bytes()
    files[name] = data
    # Stable bind paths keep an unchanged ingress running across gateway upgrades.
    path = f"./.apim/files/{hashlib.sha256(data).hexdigest()}/{name}"
    files["ingress.yml"] = files["ingress.yml"].replace("./config/ingress/" + name, path)

for name, ref in [("gateway.yml", gateway), ("ingress.yml", ingress)]:
    if not re.fullmatch(r"[a-z0-9./:_-]+@sha256:[0-9a-f]{64}", ref):
        sys.exit(f"expected immutable reference for {name}")
    content, count = re.subn(r"(?m)^    image: .+$", "    image: " + ref, files[name])
    if count != 1:
        sys.exit(f"expected one image in {name}")
    files[name] = content.encode()

manifest = dict(version=version, generation=1, gateway=gateway, ingress=ingress,
                files={name: hashlib.sha256(data).hexdigest() for name, data in files.items()})
archive = Path(output)
with zipfile.ZipFile(archive, "w") as bundle:
    for name, data in files.items():
        bundle.writestr(name, data)
    bundle.writestr("release.json", json.dumps(manifest, indent=2))
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
Path(output + ".sha256").write_text(f"{digest}  {archive.name}\n")
