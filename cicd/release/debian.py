"""Build a Debian package from the already staged Linux Electron application."""

from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

ARCHIVE_NAME = "manager-linux-x64.deb"
APP_NAME = "ReMarkableBuddiesManager"
PACKAGE_NAME = "remarkable-buddies-manager"
INSTALL_PATH = f"/opt/{APP_NAME}"
EXECUTABLES = {APP_NAME, "chrome-sandbox", "chrome_crashpad_handler"}

DEPENDENCIES = (
    "libasound2t64 | libasound2", "libatk-bridge2.0-0t64 | libatk-bridge2.0-0",
    "libatk1.0-0t64 | libatk1.0-0", "libc6", "libcairo2", "libcups2t64 | libcups2",
    "libdbus-1-3", "libdrm2", "libexpat1", "libgbm1", "libglib2.0-0t64 | libglib2.0-0",
    "libgtk-3-0t64 | libgtk-3-0", "libnspr4", "libnss3", "libpango-1.0-0",
    "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3",
    "libxkbcommon0", "libxrandr2",
)


def build_debian(source: Path, destination: Path, version: str) -> None:
    with tempfile.TemporaryDirectory(prefix="manager-debian-") as temporary:
        root = Path(temporary) / "package"
        application = root / INSTALL_PATH.lstrip("/")
        application.parent.mkdir(parents=True)
        shutil.copytree(source, application)
        application.chmod(0o755)
        for path in application.rglob("*"):
            mode = 0o755 if path.is_dir() or path.relative_to(application).as_posix() in EXECUTABLES else 0o644
            path.chmod(mode)
        # Standard Chromium setuid sandbox, installed only by the OS package manager.
        (application / "chrome-sandbox").chmod(0o4755)

        control = root / "DEBIAN"
        control.mkdir()
        (control / "control").write_text(
            f"Package: {PACKAGE_NAME}\nVersion: {version}\nArchitecture: amd64\n"
            "Maintainer: ReMarkableBuddies contributors <noreply@users.noreply.github.com>\n"
            "Section: utils\nPriority: optional\n"
            f"Depends: {', '.join(DEPENDENCIES)}\n"
            "Description: ReMarkableBuddies Manager desktop companion\n",
            encoding="utf-8",
        )
        desktop = root / f"usr/share/applications/{PACKAGE_NAME}.desktop"
        desktop.parent.mkdir(parents=True)
        desktop.write_text(
            "[Desktop Entry]\nType=Application\nName=ReMarkableBuddies Manager\n"
            f"Exec={INSTALL_PATH}/{APP_NAME}\nTerminal=false\nCategories=Utility;\n",
            encoding="utf-8",
        )
        subprocess.run(
            ["dpkg-deb", "--root-owner-group", "-Zgzip", "--build", str(root), str(destination)],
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
    required = {f"{app}/{APP_NAME}": 0o755, sandbox: 0o4755,
                identity: 0o644, launcher: 0o644}
    seen = set()
    with subprocess.Popen(["dpkg-deb", "--fsys-tarfile", installer], stdout=subprocess.PIPE) as process:
        with tarfile.open(fileobj=process.stdout, mode="r|") as archive:
            for entry in archive:
                forbidden_mode = 0o022 if entry.name == sandbox else 0o6022
                if (entry.uid, entry.gid) != (0, 0) or entry.mode & forbidden_mode:
                    raise ValueError(f"Unexpected Debian package ownership or permissions: {entry.name}")
                if entry.name not in required:
                    continue
                if entry.name in seen or not entry.isfile() or entry.mode != required[entry.name]:
                    raise ValueError(f"Unexpected Debian package file type or permissions: {entry.name}")
                seen.add(entry.name)
                if entry.name == identity and archive.extractfile(entry).read() != build_info.read_bytes():
                    raise ValueError("Embedded Debian release-profile identity mismatch")
                if entry.name == launcher:
                    commands = [line for line in archive.extractfile(entry).read().splitlines()
                                if line.startswith(b"Exec=")]
                    if commands != [f"Exec={INSTALL_PATH}/{APP_NAME}".encode()]:
                        raise ValueError("Debian desktop launcher command mismatch")
        process.stdout.close()
        if process.wait() or seen != required.keys():
            raise ValueError("Incomplete Debian package payload")
