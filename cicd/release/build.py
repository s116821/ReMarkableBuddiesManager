"""Assemble and verify the frozen Manager packages for integration and release."""
import argparse
from functools import lru_cache
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import stat
import zipfile
from artifacts import Release, output, sha256, source_identity, verify_identity as identity
from debian import ARCHIVE_NAME, EXECUTABLES, build_debian, verify_debian
TARGETS = ("browser", "win32-x64", "linux-x64")
NAMES = tuple(f"manager-{target}.zip" for target in TARGETS)

def verify_identity(manifest, release):
    identity(manifest, release, NAMES)

@lru_cache(maxsize=1)
def observer():
    # Trusted checkout code, shared with runtime quarantine; never package code.
    return runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/verify-manager-bundle.py"))

def notice_expectations(directory, core):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError("Missing or oversized retained oracle notices")
    receipts = {}
    remaining = core["MAX_NOTICES"]
    for count, path in enumerate(directory.rglob("*"), 1):
        if count > 4096:
            raise ValueError("Missing or oversized retained oracle notices")
        if path.is_symlink():
            raise ValueError("Retained notices must not contain links")
        if path.is_dir():
            continue
        receipt = core["file_receipt"](path, min(core["MAX_NOTICE"], remaining))
        name = core["ORACLE_NOTICES"] + "/" + path.relative_to(directory).as_posix()
        receipts[name] = receipt
        remaining -= receipt["bytes"]
    if not receipts:
        raise ValueError("Missing or oversized retained oracle notices")
    return receipts

def oracle_expectations(repo, oracle_root):
    core = observer()
    pin = core["decode"](core["bounded_read"](repo / "host/buddy-oracle-source.json", 16 * 1024), 16 * 1024)
    core["verify_source"](pin)
    digests = {}
    notices = {}
    for name, (_, target, _) in core["ORACLE_PLATFORMS"].items():
        raw = core["bounded_read"](oracle_root / target / "buddy-oracle/provenance.json", 16 * 1024)
        digests[name] = hashlib.sha256(raw).hexdigest()
        notices[name] = notice_expectations(oracle_root / target / "notices", core)
    return dict(expected_source=pin, retained_provenance_sha256=digests, retained_notices=notices)

def verify_packages(directory, release, *, oracle_root=None, repo=None):
    repo = Path(repo) if repo is not None else Path(__file__).resolve().parents[2]
    expected = oracle_expectations(repo, Path(oracle_root)) if oracle_root is not None else {}
    return observer()["inspect_bundle"](directory.resolve(), release.tag, release.sha, **expected)

def verify_candidate(directory, release, installer_sha256, *, oracle_root=None, repo=None):
    if {path.name for path in directory.iterdir()} != {"packages", ARCHIVE_NAME}:
        raise ValueError("Unexpected or missing candidate file")
    installer = directory / ARCHIVE_NAME
    if not 0 < installer.lstat().st_size <= 512 * 1024 * 1024 or sha256(installer) != installer_sha256:
        raise ValueError("Debian installer differs from the frozen build")
    return verify_packages(directory / "packages", release, oracle_root=oracle_root, repo=repo)

def oracle_input_copies(repo, oracle_root, expected_source):
    """Preflight both original Build inputs before mutating either package."""
    core = observer()
    copies = []
    for name, (filename, target, _) in core["ORACLE_PLATFORMS"].items():
        platform = name.removeprefix("manager-").removesuffix(".zip")
        host = repo / f"out/packages/ReMarkableBuddiesManager-{platform}/resources/host"
        for parent in (host, host / "third-party"):
            if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
                raise ValueError("Oracle destination parent is not a package directory")
        packaged_pin = core["decode"](core["bounded_read"](host / "buddy-oracle-source.json", 16 * 1024), 16 * 1024)
        if packaged_pin != expected_source:
            raise ValueError("Packaged oracle source differs from candidate checkout")
        source = oracle_root / target / "buddy-oracle"
        if source.is_symlink() or {file.name for file in source.iterdir()} != {filename, "provenance.json"}:
            raise ValueError("Unexpected retained oracle resource inventory")
        for file in source.iterdir():
            core["regular"](file, core["MAX_PACKAGE"] if file.name == filename else 16 * 1024)
        notices = oracle_root / target / "notices"
        for original, destination in ((source, host / "buddy-oracle"), (notices, host / "third-party/buddy-oracle")):
            if destination.exists() or destination.is_symlink():
                raise ValueError("Oracle destination already exists; use fresh build staging")
            copies.append((original, destination))
    return copies

def archive_package(source, destination, *, linux=False):
    oracle = "resources/host/buddy-oracle/reader-buddy"
    with zipfile.ZipFile(destination, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(source.rglob("*")):
            if path.is_file():
                member = path.relative_to(source).as_posix()
                item = zipfile.ZipInfo(member)
                item.create_system = 3
                mode = 0o755 if linux and (path.name in EXECUTABLES or member == oracle) else 0o644
                item.external_attr = (stat.S_IFREG | mode) << 16
                item.compress_type = zipfile.ZIP_DEFLATED
                archive.writestr(item, path.read_bytes())

def assemble(repo, release, directory, *, oracle_root=None):
    source_identity(repo, release)
    expected = {}
    copies = []
    if oracle_root is not None:
        oracle_root = Path(oracle_root)
        expected = oracle_expectations(repo, oracle_root)
        copies = oracle_input_copies(repo, oracle_root, expected["expected_source"])
    directory.mkdir(parents=True, exist_ok=False)
    portable = directory / "packages"
    portable.mkdir()
    for original, destination in copies:
        # An interrupted copy is unpublished; never overwrite it on retry.
        shutil.copytree(original, destination)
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
    observer()["inspect_bundle"](portable.resolve(), release.tag, release.sha, **expected)
    return sha256(directory / ARCHIVE_NAME)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("assemble", "verify", "verify-debian"))
    parser.add_argument("--source", type=Path, default=Path.cwd())
    parser.add_argument("--tag", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--installer-sha256")
    parser.add_argument("--oracle-root", type=Path, help="Original Build inputs, never extracted candidate metadata")
    args = parser.parse_args()
    release = Release(args.tag, args.sha)
    if args.mode == "assemble":
        digest = assemble(args.source.resolve(), release, args.output.resolve(), oracle_root=args.oracle_root)
        output(installer_sha256=digest)
    elif args.mode == "verify":
        verify_candidate(args.output.resolve(), release, args.installer_sha256, oracle_root=args.oracle_root,
                         repo=args.source.resolve())
    else:
        verify_debian(args.output / ARCHIVE_NAME, args.source / "electron/build-info.json", release.tag[1:])
