"""Stage the Apple Silicon offline resources from four single-platform OCI layouts."""
import argparse
import hashlib
import io
import json
import os
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

ROLES = ("app", "computer", "postgres", "busybox")
# Colima 0.10.3 embedded/images/images.txt, colima-core v0.10.4, Ubuntu arm64 Docker disk.
GUEST_SHA512 = "32242674b046b5057e60c4aba334b51e3665f05412cda89ed081cc2de153ae5c41f6b105b5c442cbe48d78e2cc21e9ba1950e406b6fb4fc2fd1dd2259240abbd"


def file_hash(file, algorithm="sha256"):
    digest = hashlib.new(algorithm)
    with file.open("rb") as reader:
        for chunk in iter(lambda: reader.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def blob(layout, descriptor):
    digest = descriptor["digest"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("Unsupported OCI digest")
    path = layout / "blobs" / "sha256" / digest[7:]
    if path.stat().st_size != descriptor["size"] or file_hash(path) != digest[7:]:
        raise ValueError(f"OCI blob failed verification: {digest}")
    return path


def read_image(layout, blobs):
    descriptors = json.loads((layout / "index.json").read_text())["manifests"]
    matching = [d for d in descriptors if d.get("platform", {}).get("os") == "linux"
                and d["platform"].get("architecture") == "arm64"]
    if matching:
        descriptors = list({d["digest"]: d for d in matching}.values())
    if len(descriptors) != 1:
        raise ValueError(f"Expected one exported linux/arm64 image in {layout}")
    descriptor = descriptors[0]
    contents = json.loads(blob(layout, descriptor).read_bytes())
    if "layers" not in contents:
        raise ValueError("Export a single-platform manifest without attestations")
    for item in [descriptor, contents["config"], *contents["layers"]]:
        if item["digest"] not in blobs:
            blobs[item["digest"]] = blob(layout, item)
    config = json.loads(blobs[contents["config"]["digest"]].read_bytes())
    if (config["os"], config["architecture"]) != ("linux", "arm64"):
        raise ValueError("The Apple Silicon package requires linux/arm64 images")
    return descriptor


def put_json(archive, name, data):
    content = json.dumps(data).encode()
    header = tarfile.TarInfo(name)
    header.size = len(content)
    archive.addfile(header, io.BytesIO(content))


def stage_images(layouts, output):
    blobs = {}
    images = {role: read_image(layouts / role, blobs) for role in ROLES}
    ids = {role: descriptor["digest"] for role, descriptor in images.items()}
    tag = "offline-" + hashlib.sha256(" ".join(ids.values()).encode()).hexdigest()[:16]
    descriptors = []
    for role, descriptor in images.items():
        ref = f"coginebot-bundled/{role}:{tag}"
        descriptors.append({**descriptor, "annotations": {
            "io.containerd.image.name": "docker.io/" + ref, "org.opencontainers.image.ref.name": tag
        }})
    image_tar = output / "images.tar"
    with tarfile.open(image_tar, "w", format=tarfile.USTAR_FORMAT) as archive:
        put_json(archive, "oci-layout", {"imageLayoutVersion": "1.0.0"})
        put_json(archive, "index.json", {"schemaVersion": 2,
                 "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": descriptors})
        for digest, source in sorted(blobs.items()):
            entry = tarfile.TarInfo("blobs/" + digest.replace(":", "/"))
            entry.size = source.stat().st_size
            with source.open("rb") as reader:
                archive.addfile(entry, reader)
    (output / "manifest.json").write_text(json.dumps({
        "format": 1, "platform": "linux/arm64", "tag": tag, "images": ids,
        "archiveSha256": file_hash(image_tar),
    }, indent=2) + "\n")


def stage_runtime(guest, output):
    if file_hash(guest, "sha512") != GUEST_SHA512:
        raise ValueError("Expected the pristine colima-core v0.10.4 arm64 Docker guest")
    shutil.copyfile(guest, output / "guest.raw.gz")
    (output / "bin").mkdir()
    for formula, binary in [("colima", "colima"), ("lima", "limactl"),
                            ("docker", "docker"), ("docker-compose", "docker-compose")]:
        prefix = Path(subprocess.check_output(["brew", "--prefix", formula], text=True).strip())
        shutil.copy2(prefix / "bin" / binary, output / "bin" / binary)
        notices = output / "licenses" / formula
        notices.mkdir(parents=True)
        for name in ("LICENSE", "NOTICE", "sbom.spdx.json"):
            if (prefix / name).is_file():
                shutil.copyfile(prefix / name, notices / name)
        if formula == "lima":
            shutil.copy2(prefix / "bin/lima", output / "bin/lima")
            shared = output / "share" / "lima"
            shared.mkdir(parents=True)
            shutil.copy2(prefix / "share/lima/lima-guestagent.Linux-aarch64.gz", shared)
            shutil.copytree(prefix / "share/lima/templates", shared / "templates")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--layouts", required=True, type=Path, help="directory with app, computer, postgres and busybox OCI layouts")
    parser.add_argument("--guest", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        parser.error("Build the full edition on an Apple Silicon Mac")
    if args.output.exists():
        parser.error("Choose a new output directory")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as temporary:
        stage = Path(temporary) / "offline"
        stage.mkdir()
        stage_runtime(args.guest, stage)
        stage_images(args.layouts, stage)
        os.rename(stage, args.output)


if __name__ == "__main__":
    main()
