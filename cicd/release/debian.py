"""Package the Linux Electron app and verify the retained Debian payload."""

import hashlib
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import zipfile

ARCHIVE_NAME = "manager-linux-x64.deb"
APP_NAME = "ReMarkableBuddiesManager"
PACKAGE_NAME = "remarkable-buddies-manager"
INSTALL_PATH = f"/usr/lib/{PACKAGE_NAME}"
EXECUTABLES = {APP_NAME, "chrome-sandbox", "chrome_crashpad_handler"}

def build_debian(source: Path, destination: Path, version: str) -> None:
    with tempfile.TemporaryDirectory(prefix="manager-debian-") as temporary:
        subprocess.run(
            ["node", Path(__file__).with_name("package-debian.mjs"), source, destination, version],
            env=dict(os.environ, TMPDIR=temporary),
            check=True,
        )


def verify_debian(installer: Path, build_info: Path, version: str) -> None:
    for field, expected in (("Package", PACKAGE_NAME), ("Version", version), ("Architecture", "amd64")):
        actual = subprocess.check_output(["dpkg-deb", "--field", installer, field], text=True).strip()
        if actual != expected:
            raise ValueError(f"Debian package {field} mismatch")

    app = "." + INSTALL_PATH
    identity = f"{app}/build-info.json"
    sandbox = f"{app}/chrome-sandbox"
    launcher = f"./usr/share/applications/{PACKAGE_NAME}.desktop"
    binary_link = f"./usr/bin/{PACKAGE_NAME}"
    required = {f"{app}/{APP_NAME}": 0o755, sandbox: 0o4755,
                identity: 0o644, launcher: 0o644, binary_link: 0o777}
    # The installer must ship the same working backup command, source pin and notices as the verified Linux ZIP.
    host_dirs = ("resources/host/buddy-oracle", "resources/host/third-party/buddy-oracle")
    host_prefixes = tuple(directory + "/" for directory in host_dirs)
    host_digests = {}
    with zipfile.ZipFile(installer.parent / "packages/manager-linux-x64.zip") as portable:
        for item in portable.infolist():
            member = item.filename
            if (member == "resources/host/buddy-oracle-source.json"
                    or member.startswith(host_prefixes)):
                name = f"{app}/{member}"
                required[name] = (item.external_attr >> 16) & 0o7777
                with portable.open(item) as data:
                    host_digests[name] = hashlib.file_digest(data, "sha256").digest()
    seen = set()
    with subprocess.Popen(["dpkg-deb", "--fsys-tarfile", installer], stdout=subprocess.PIPE) as process:
        with tarfile.open(fileobj=process.stdout, mode="r|") as archive:
            for entry in archive:
                if entry.name == binary_link:
                    if (entry.name in seen or not entry.issym() or (entry.uid, entry.gid) != (0, 0)
                            or entry.linkname != f"../lib/{PACKAGE_NAME}/{APP_NAME}"):
                        raise ValueError("Debian desktop executable link mismatch")
                    seen.add(entry.name)
                    continue
                forbidden_mode = 0o022 if entry.name == sandbox else 0o6022
                if (entry.uid, entry.gid) != (0, 0) or entry.mode & forbidden_mode:
                    raise ValueError(f"Unexpected Debian package ownership or permissions: {entry.name}")
                if entry.name not in required:
                    member = entry.name.removeprefix(app + "/")
                    if not entry.isdir() and (member in host_dirs or member.startswith(host_prefixes)):
                        raise ValueError("Unexpected Debian host command or notice")
                    continue
                if entry.name in seen or not entry.isfile() or entry.mode != required[entry.name]:
                    raise ValueError(f"Unexpected Debian package file type or permissions: {entry.name}")
                seen.add(entry.name)
                if entry.name in host_digests:
                    with archive.extractfile(entry) as contents:
                        if hashlib.file_digest(contents, "sha256").digest() != host_digests[entry.name]:
                            raise ValueError("Debian host command or notices differ from the Linux ZIP")
                if entry.name == identity and archive.extractfile(entry).read() != build_info.read_bytes():
                    raise ValueError("Embedded Debian release-profile identity mismatch")
                if entry.name == launcher:
                    commands = [line for line in archive.extractfile(entry).read().splitlines()
                                if line.startswith(b"Exec=")]
                    if commands != [f"Exec={PACKAGE_NAME} %U".encode()]:
                        raise ValueError("Debian desktop launcher command mismatch")
        process.stdout.close()
        if process.wait() or seen != required.keys():
            raise ValueError("Incomplete Debian package payload")
