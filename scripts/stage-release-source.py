"""Stage PartyLine source for an isolated release without copying previous builds."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Reviewed PartyLine source tree")
    parser.add_argument("destination", type=Path, help="New release source directory")
    args = parser.parse_args()
    source = args.source.resolve()
    destination = args.destination.parent.resolve() / args.destination.name
    if not (source / "frontend/src-tauri/tauri.conf.json").is_file():
        parser.error("The source must contain PartyLine's Tauri configuration.")
    if os.path.lexists(destination):
        parser.error("The destination already exists.")
    if destination.is_relative_to(source) and not destination.parent.is_relative_to(source / "target"):
        parser.error("Use a destination under target/ or outside the source tree.")

    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".partyline-stage-", dir=destination.parent) as tmp:
        staged = Path(tmp) / "source"
        subprocess.run([
            "rsync", "-a",
            "--exclude=.git", "--exclude=target", "--exclude=node_modules",
            "--exclude=.next", "--exclude=/frontend/out", "--exclude=*.tsbuildinfo",
            "--exclude=__pycache__", "--exclude=.venv", "--exclude=.DS_Store",
            "--exclude=.env", "--exclude=.env.local", "--exclude=.env.*.local",
            f"{source}/", f"{staged}/",
        ], check=True)
        dependencies = source / "frontend/node_modules"
        if dependencies.is_dir():
            (staged / "frontend/node_modules").symlink_to(dependencies.resolve(), target_is_directory=True)
        staged.rename(destination)


if __name__ == "__main__":
    main()
