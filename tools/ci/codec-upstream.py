"""Replay codec patches and compare optional upstream candidates without changing release receipts."""

import argparse
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import time
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[2]
TOOLS = ROOT / "tools"
ARCHIVES = ROOT / "tests/storage/fixtures/archive-codec-current/source-archives"
HB = ROOT / "src/images/system-fonts/harfbuzz"
JPEG = ROOT / "src/images/jpeg-codec"
COMMIT = re.compile("[0-9a-f]{40}")


def digest(data):
    return sha256(data).hexdigest()


def read(url):
    for attempt in range(4):
        try:
            with urlopen(url, timeout=60) as response:
                return response.read()
        except OSError:
            if attempt == 3:
                raise
            time.sleep(2**attempt)


def check(name, data, pin):
    if digest(data) != pin["sha256"] or len(data) != pin["bytes"]:
        raise ValueError(f"{name} differs from its source lock")


def member(data, name):
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as archive:
        info = archive.getmember(name)
        if not info.isfile() or info.size > 16 * 1024 * 1024:
            raise ValueError(f"Unexpected member {name}")
        return archive.extractfile(info).read()


def emit(args, path, data, original):
    status = "unchanged" if digest(data) == original else "changed"
    print(f"{status} {path} {len(data)} {digest(data)}")
    if args.export:
        out = args.export / path
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(data)
    if not args.revision and status != "unchanged":
        raise ValueError(f"Source drift in {path}")


def archives(args):
    recipe = json.loads((TOOLS / "archive-codec-sources.json").read_bytes())
    for record in recipe["files"]:
        check(record["filename"], (TOOLS / record["filename"]).read_bytes(), record)
    for pin in recipe["sourceArchives"]:
        name = pin["name"]
        if args.component and args.component != name:
            continue
        if args.revision:
            url = pin["url"].replace(pin["version"], args.revision)
            directory = pin["directory"].replace(pin["version"], args.revision)
            data = read(url)
            if digest(data) != args.sha256:
                raise ValueError(f"{url} differs from the requested SHA-256")
        else:
            directory = pin["directory"]
            data = (ARCHIVES / pin["archiveName"]).read_bytes()
            check(name, data, pin)
        print(f"{directory} {len(data)} {digest(data)}")
        for patch in recipe["patches"]:
            if patch["component"] != name:
                continue
            path = patch["member"]
            before = member(data, directory + "/" + path)
            emit(args, name + "/original/" + path, before, patch["originalSha256"])
            with TemporaryDirectory(prefix="codec-patch-") as temp:
                target = Path(temp) / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(before)
                source = (TOOLS / patch["filename"]).resolve()
                command = ["git", "-c", "core.autocrlf=false", "apply", "--whitespace=error-all"]
                result = subprocess.run([*command, source], cwd=temp, capture_output=True, text=True)
                if result.returncode:
                    reverse = subprocess.run([*command, "--reverse", "--check", source], cwd=temp, capture_output=True)
                    reason = "already present, review removal" if not reverse.returncode else result.stderr
                    raise ValueError(f"{source.name} {reason}")
                after = target.read_bytes()
                emit(args, name + "/patched/" + path, after, patch["patchedSha256"])
                if not args.revision and path.endswith("_rar5.c") and after != source.with_suffix(".c").read_bytes():
                    raise ValueError("Current RAR5 copy differs from the production patch")


def harfbuzz(args):
    offer = json.loads((HB / "source-offer.json").read_bytes())
    change = offer["patch"]
    for entry in offer["archives"]:
        data = (HB / entry["path"]).read_bytes()
        check(entry["path"], data, entry)
    if args.revision:
        before = read(f"https://raw.githubusercontent.com/harfbuzz/harfbuzzjs/{args.revision}/Makefile")
    else:
        before = member((HB / change["inputArchive"]).read_bytes(), change["inputMember"])
    emit(args, "hbjs/Makefile", before, change["beforeSha256"])
    flag = b"\t-DHB_TINY \\\n"
    if before.count(flag) != 1:
        raise ValueError("Review HarfBuzz build options, the tiny build flag changed")
    after = before.replace(flag, b"")
    emit(args, "hbjs/Makefile.complete", after, change["after"]["sha256"])
    if not args.revision and after != (HB / change["after"]["path"]).read_bytes():
        raise ValueError("HarfBuzz Makefile differs from the upstream transformation")


def skia(args):
    offer = json.loads((JPEG / "source-offer.json").read_bytes())
    reference = offer["nativeReference"]
    commit = args.revision or reference["skiaCommit"]
    if not COMMIT.fullmatch(commit):
        raise ValueError("Expected a complete Skia commit")
    url = reference["skiaRepository"].replace("github.com", "raw.githubusercontent.com") + "/" + commit + "/"
    sources = {"LICENSE.Skia": "LICENSE", "Skia.DEPS": "DEPS"}
    for record in offer["recipeInputs"]:
        name = Path(record["filename"]).name
        if name.endswith(".reference.cpp"):
            sources[name] = "src/codec/" + name.replace(".reference.", ".")
    if len(sources) < 3:
        raise ValueError("Missing Skia reference files")
    deps = None
    for name, source in sources.items():
        data = read(url + source)
        if name == "Skia.DEPS":
            deps = data
        retained = (JPEG / name).read_bytes()
        record = next(r for r in offer["recipeInputs"] if Path(r["filename"]).name == name)
        check(name, retained, record)
        emit(args, "skia/" + name, data, record["sha256"])
    skcms = read(url + reference["skcmsVersionSource"]).decode().strip()
    if not COMMIT.fullmatch(skcms):
        raise ValueError("Expected a complete skcms dependency revision")
    print("skcms", skcms)
    for pin in offer["archives"]:
        check(pin["id"], (JPEG / pin["filename"]).read_bytes(), pin)
        if pin["id"] == "skcms" and pin["commit"] != skcms and not args.revision:
            raise ValueError("skcms pin differs from Skia")
        if pin["id"] == "libjpeg-turbo" and pin["commit"].encode() not in deps:
            if not args.revision:
                raise ValueError("JPEG pin differs from Skia DEPS")
            print("Review libjpeg-turbo in the candidate DEPS")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--component", choices=["skia", "hbjs", "libarchive", "zlib", "xz", "bzip2"])
    parser.add_argument("--revision", help="Candidate commit or archive version")
    parser.add_argument("--sha256", help="Candidate archive SHA-256")
    parser.add_argument("--export", type=Path, help="New directory for comparison outputs")
    args = parser.parse_args()
    if args.revision:
        if args.component in ("skia", "hbjs"):
            if not COMMIT.fullmatch(args.revision):
                parser.error("Supply a full commit")
        elif not args.component or not re.fullmatch(r"\d+(?:\.\d+){1,3}", args.revision) or not re.fullmatch("[0-9a-f]{64}", args.sha256 or ""):
            parser.error("Supply an archive component, numeric release version and SHA-256")
    if args.export:
        args.export.mkdir(parents=True, exist_ok=False)
    if args.component not in ("skia", "hbjs"):
        archives(args)
    if args.component in (None, "hbjs"):
        harfbuzz(args)
    if args.component in (None, "skia"):
        skia(args)


if __name__ == "__main__":
    main()
