"""Pack a single-platform service OCI layout for a cold pull. Runs offline on Linux."""

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path

MANIFEST = "application/vnd.oci.image.manifest.v1+json"
INDEX = "application/vnd.oci.image.index.v1+json"
LAYER = "application/vnd.oci.image.layer.v1.tar+zstd"


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(file):
    with file.open("rb") as reader:
        return "sha256:" + hashlib.file_digest(reader, "sha256").hexdigest()


def blob_path(layout, checksum):
    algorithm, hex_value = checksum.split(":", 1)
    if algorithm != "sha256" or len(hex_value) != 64 or any(c not in "0123456789abcdef" for c in hex_value):
        raise ValueError("Expected a SHA-256 digest")
    return layout / "blobs" / algorithm / hex_value


def put_json(layout, media_type, value):
    data = encode(value)
    checksum = "sha256:" + hashlib.sha256(data).hexdigest()
    blob_path(layout, checksum).write_bytes(data)
    return {"mediaType": media_type, "digest": checksum, "size": len(data)}


def tagged(layout, descriptor, name):
    (layout / "oci-layout").write_bytes(encode({"imageLayoutVersion": "1.0.0"}))
    annotations = {**descriptor.get("annotations", {}), "org.opencontainers.image.ref.name": name}
    named = {**descriptor, "annotations": annotations}
    (layout / "index.json").write_bytes(encode({"schemaVersion": 2, "mediaType": INDEX, "manifests": [named]}))


def unpack(source, scratch):
    descriptors = json.loads((source / "index.json").read_bytes())["manifests"]
    if len(descriptors) != 1 or descriptors[0]["mediaType"] != MANIFEST:
        raise ValueError("Export one OCI image without attestations")
    desc = descriptors[0]
    # umoci needs a named reference. Leave the input layout untouched.
    view = scratch / "source"
    (view / "blobs/sha256").mkdir(parents=True)
    manifest = json.loads(blob_path(source, desc["digest"]).read_bytes())
    for item in [desc, manifest["config"], *manifest["layers"]]:
        out = blob_path(view, item["digest"])
        if out.exists():
            continue
        src = blob_path(source, item["digest"])
        if src.stat().st_size != item["size"] or digest(src) != item["digest"]:
            raise ValueError("Source OCI blob failed verification")
        try:
            os.link(src, out)
        except OSError:
            shutil.copyfile(src, out)
    tagged(view, desc, "source")
    config = json.loads(blob_path(view, manifest["config"]["digest"]).read_bytes())
    if config.get("os") != "linux":
        raise ValueError("Expected a Linux container")
    bundle = scratch / "bundle"
    subprocess.run(["umoci", "unpack", "--image", f"{view}:source", str(bundle)], check=True)
    return bundle / "rootfs", desc, manifest, config


def file_orders(root):
    directories = [b"."]
    leaves = []
    prefix = {}
    base = os.fsencode(root)

    def walk_error(error):
        raise error

    for parent, dirs, files in os.walk(base, onerror=walk_error):
        for name in dirs + files:
            path = os.path.join(parent, name)
            relative = b"./" + os.path.relpath(path, base)
            mode = os.lstat(path).st_mode
            if stat.S_ISDIR(mode):
                directories.append(relative)
                continue
            if stat.S_ISSOCK(mode):
                raise ValueError("Cannot represent live sockets in an OCI layer")
            leaves.append(relative)
            if stat.S_ISREG(mode):
                with open(path, "rb") as f:
                    prefix[relative] = f.read(96)
    directories.sort()

    def family(path):
        name = os.path.basename(path)
        return os.path.splitext(name)[1].lower(), name, path

    return {
        "path": sorted(directories + leaves),
        "name": directories + sorted(leaves, key=family),
        "content": directories + sorted(leaves, key=lambda p: (prefix.get(p, b""), family(p))),
    }


def archive(root, ordered, target):
    # Keep hard links, devices, symlink ownership, subsecond mtimes and file capabilities.
    pax = "delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f"
    args = ["tar", "--create", "--format=pax", "--numeric-owner", "--acls", "--selinux",
            "--xattrs", "--xattrs-include=*", "--sparse", f"--pax-option={pax}", "--no-recursion",
            "--null", "--verbatim-files-from", "--file", str(target), "--files-from=-"]
    subprocess.run(args, cwd=root, input=b"\0".join(ordered) + b"\0", check=True)


def compress(source, trial, best, level, window, extra=()):
    args = ["zstd", "--quiet", "--force", "--single-thread", "--ultra", f"-{level}",
            f"--long={window}", *extra, str(source), "-o", str(trial)]
    subprocess.run(args, check=True)
    size = trial.stat().st_size
    settings = " ".join([f"zstd-{level}", f"window-{window}", *extra])
    print(f"{settings}: {size} bytes", flush=True)
    if best.exists() and size >= best.stat().st_size:
        return False
    trial.replace(best)
    return True


def pack(source, destination):
    if os.path.lexists(destination):
        raise ValueError(f"Output already exists: {destination}")
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        scratch = Path(temp)
        root, desc, manifest, config = unpack(source, scratch)
        work_tar, trial, best = (scratch / f for f in ("root.tar", "trial.zst", "best.zst"))
        best_diff = None
        for ordering, paths in file_orders(root).items():
            print(f"Ordering: {ordering}", flush=True)
            archive(root, paths, work_tar)
            diff = digest(work_tar)
            for level, window in [(20, 27), (22, 27), (22, 28)]:
                if compress(work_tar, trial, best, level, window):
                    best_diff = diff

        # Docker/containerd can unpack a 512 MiB window. A larger window can
        # produce a smaller blob that fails extraction on a cold pull.
        subprocess.run(["zstd", "--quiet", "--force", "-d", "--long=28", str(best),
                        "-o", str(work_tar)], check=True)
        print("Refining the smallest ordering", flush=True)
        compress(work_tar, trial, best, 22, 29)
        tuning = "--zstd=chainLog=28,hashLog=26,searchLog=10,targetLength=2048"
        compress(work_tar, trial, best, 22, 29, [tuning])

        # Verify the winning compressed stream before emitting the new manifest.
        decode = ["zstd", "--quiet", "-dc", "--long=29", str(best)]
        with subprocess.Popen(decode, stdout=subprocess.PIPE) as decoder:
            actual = "sha256:" + hashlib.file_digest(decoder.stdout, "sha256").hexdigest()
            if decoder.wait() or actual != best_diff:
                raise ValueError("Packed root filesystem failed verification")
        result = scratch / "result"
        (result / "blobs/sha256").mkdir(parents=True)
        best_size = best.stat().st_size
        layer_digest = digest(best)
        best.rename(blob_path(result, layer_digest))
        config["rootfs"] = {"type": "layers", "diff_ids": [best_diff]}
        config["history"] = [{"created_by": "Pack the service root filesystem"}]
        manifest["config"] = put_json(result, manifest["config"]["mediaType"], config)
        manifest["layers"] = [{"mediaType": LAYER, "digest": layer_digest, "size": best_size}]
        packed = put_json(result, MANIFEST, manifest)
        if "platform" in desc:
            packed["platform"] = desc["platform"]
        tagged(result, packed, "compact")
        result.rename(destination)
        print(f"Selected {best_size} compressed layer bytes", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    pack(args.source.resolve(), args.destination.absolute())
