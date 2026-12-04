"""Assemble and verify the frozen Manager packages for integration and release."""
import argparse
import json
from pathlib import Path
import shutil
import stat
import zipfile
from artifacts import Release, output, sha256, source_identity, verify_identity as identity, verify_packages as packages
from debian import ARCHIVE_NAME, EXECUTABLES, build_debian, verify_debian
TARGETS = ("browser", "win32-x64", "linux-x64")
NAMES = tuple(f"manager-{target}.zip" for target in TARGETS)

def verify_identity(manifest, release):
    identity(manifest, release, NAMES)

def verify_packages(directory, release):
    manifest = packages(directory, release, NAMES)
    for name in NAMES:
        with zipfile.ZipFile(directory / name) as archive:
            if json.loads(archive.read("build-info.json")) != dict(
                    version=release.tag[1:], sha=release.sha, tag=release.tag, official=True):
                raise ValueError("Embedded release-profile identity mismatch")
            if name == "manager-linux-x64.zip" and ARCHIVE_NAME in archive.namelist():
                raise ValueError("Debian installer is nested in the portable ZIP")
    return manifest

def verify_candidate(directory, release, installer_sha256):
    if {path.name for path in directory.iterdir()} != {"packages", ARCHIVE_NAME}:
        raise ValueError("Unexpected or missing candidate file")
    installer = directory / ARCHIVE_NAME
    if not 0 < installer.lstat().st_size <= 512 * 1024 * 1024 or sha256(installer) != installer_sha256:
        raise ValueError("Debian installer differs from the frozen build")
    return verify_packages(directory / "packages", release)

def archive_package(source, destination, *, linux=False):
    with zipfile.ZipFile(destination, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(source.rglob("*")):
            if path.is_file():
                item = zipfile.ZipInfo(path.relative_to(source).as_posix())
                item.create_system = 3
                mode = 0o755 if linux and path.name in EXECUTABLES else 0o644
                item.external_attr = (stat.S_IFREG | mode) << 16
                item.compress_type = zipfile.ZIP_DEFLATED
                archive.writestr(item, path.read_bytes())

def assemble(repo, release, directory):
    source_identity(repo, release)
    directory.mkdir(parents=True, exist_ok=False)
    portable = directory / "packages"
    portable.mkdir()
    browser = repo / "dist/manager/browser"
    shutil.copyfile(repo / "electron/build-info.json", browser / "build-info.json")
    archive_package(browser, portable / "manager-browser.zip")
    for platform in ("win32", "linux"):
        package = repo / f"out/packages/ReMarkableBuddiesManager-{platform}-x64"
        shutil.copyfile(repo / "electron/build-info.json", package / "build-info.json")
        archive_package(package, portable / f"manager-{platform}-x64.zip", linux=platform == "linux")
        if platform == "linux":
            build_debian(package, directory / ARCHIVE_NAME, release.tag[1:])
    manifest = dict(tag=release.tag, sha=release.sha, version=release.tag[1:],
                    packages={name: sha256(portable / name) for name in NAMES})
    (portable / "provenance.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    verify_packages(portable, release)
    return sha256(directory / ARCHIVE_NAME)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("assemble", "verify", "verify-debian"))
    parser.add_argument("--source", type=Path, default=Path.cwd())
    parser.add_argument("--tag", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--installer-sha256")
    args = parser.parse_args()
    release = Release(args.tag, args.sha)
    if args.mode == "assemble":
        output(installer_sha256=assemble(args.source.resolve(), release, args.output.resolve()))
    elif args.mode == "verify":
        verify_candidate(args.output.resolve(), release, args.installer_sha256)
    else:
        verify_debian(args.output / ARCHIVE_NAME, args.source / "electron/build-info.json", release.tag[1:])
