"""Validate the release tag and the Windows VSIX using the standard library."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def release_tag(version, ref_type, ref_name):
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError(f"Expected a numeric major.minor.patch version, got {version!r}")
    if ref_type != "tag":
        return f"v{version}"
    if ref_name not in (version, f"v{version}", f"V{version}"):
        raise ValueError(f"Tag {ref_name!r} does not match package.json version {version}")
    return ref_name


def verify(package, path):
    with zipfile.ZipFile(path) as archive:
        damaged = archive.testzip()
        if damaged:
            raise ValueError(f"Bad CRC in {damaged}")
        manifest = ET.fromstring(archive.read("extension.vsixmanifest"))
        identity = manifest.find(".//{*}Identity")
        expected = {
            "Id": package["name"], "Publisher": package["publisher"],
            "Version": package["version"], "TargetPlatform": "win32-x64",
        }
        if identity is None or any(identity.get(k) != v for k, v in expected.items()):
            raise ValueError(f"Unexpected VSIX identity, expected {expected}")
        for file in (
            "package.json", "bin/source-onsight-engine.exe", "bin/panel-hover.exe", "dist/extension.js",
            "media/webview.js", "media/relationGraph.js", "media/webview.css",
            "media/symbols.js", "media/symbols.css", "media/fileSymbols.js",
            "NOTICE", "licenses/THIRD_PARTY_NOTICES.txt",
        ):
            data = archive.read("extension/" + file)
            if not data or data != (ROOT / file).read_bytes():
                raise ValueError(f"Missing or stale package file: {file}")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    path.with_suffix(".vsix.sha256").write_text(
        f"{digest}  {path.name}\n", encoding="ascii", newline="\n"
    )
    print(f"Verified {path.name} ({package['version']}) SHA-256 {digest}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=["version", "verify"])
    args = parser.parse_args()
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    tag = release_tag(package["version"], os.getenv("GITHUB_REF_TYPE"), os.getenv("GITHUB_REF_NAME"))
    # Match vsce's default name regardless of the tag's optional v/V prefix.
    artifact = f"source-onsight-win32-x64-{package['version']}"
    if args.step == "version":
        print(f"Release tag: {tag}")
        if os.getenv("GITHUB_OUTPUT"):
            # A packaged release knows its own public GitHub channel. No origin
            # lookup at runtime and no workspace-level update server overrides.
            source = os.environ["GITHUB_REPOSITORY"]
            if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", source):
                raise ValueError("Expected owner/repo for GITHUB_REPOSITORY")
            package["sourceOnsightReleaseRepository"] = source
            (ROOT / "package.json").write_text(
                json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n"
            )
            commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
            notes = f"releases/v{package['version']}.md"
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
                print(f"tag={tag}", f"commit={commit}", f"artifact={artifact}", sep="\n", file=output)
                if (ROOT / notes).is_file():
                    print(f"notes={notes}", file=output)
    else:
        verify(package, ROOT / f"{artifact}.vsix")
