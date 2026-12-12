"""Generate redistributable notices from locked, locally cached dependencies.

Run cargo fetch --locked and npm ci first. No network or local paths are emitted.
"""
import hashlib
import json
import os
from pathlib import Path
import tomllib

ROOT = Path(__file__).resolve().parent.parent


def license_texts(directory):
    result = []
    for file in sorted(directory.iterdir()):
        if file.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE")) and file.is_file():
            if file.is_symlink() or file.stat().st_size > 512 * 1024:
                raise ValueError(f"Invalid license input for {directory.name}")
            result.append(file.read_text(encoding="utf-8-sig", errors="replace").strip())
    return result


def generate():
    cargo_home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
    lock = tomllib.loads((ROOT / "src-tauri/Cargo.lock").read_text(encoding="utf-8-sig"))
    rows = []
    for package in lock["package"]:
        if not package.get("source", "").startswith("registry+"):
            continue
        name, version = package["name"], package["version"]
        matches = list((cargo_home / "registry/src").glob(f"*/{name}-{version}/Cargo.toml"))
        if len(matches) != 1:
            raise ValueError(f"Fetch the exact locked crate first: {name} {version}")
        directory = matches[0].parent
        metadata = tomllib.loads(matches[0].read_text(encoding="utf-8"))["package"]
        texts = license_texts(directory)
        declared_file = metadata.get("license-file")
        if declared_file:
            file = (directory / declared_file).resolve()
            if not file.is_relative_to(directory.resolve()):
                raise ValueError(f"License escapes crate: {name}")
            text = file.read_text(encoding="utf-8-sig", errors="replace").strip()
            if text not in texts:
                texts.append(text)
        rows.append((f"Rust: {name} {version}", metadata.get("license", "See license file"),
                     f"https://crates.io/crates/{name}/{version}", texts))

    npm = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8-sig"))
    for relative, package in npm["packages"].items():
        if not relative:
            continue
        directory = (ROOT / relative).resolve()
        if not directory.is_relative_to((ROOT / "node_modules").resolve()):
            raise ValueError("Package path escapes node_modules")
        name = relative.removeprefix("node_modules/")
        version = package["version"]
        texts = license_texts(directory) if directory.is_dir() else []
        if name in ("mediabunny", "@tauri-apps/api") and not texts:
            raise ValueError(f"Install runtime dependency notices first: {name}")
        rows.append((f"npm: {name} {version}", package.get("license", "See upstream package"),
                     f"https://www.npmjs.com/package/{name}/v/{version}", texts))

    for title, directory, source in [
        ("Vendored UI: Lucide 0.468.0", "assets/icons/lucide", "https://github.com/lucide-icons/lucide/tree/0.468.0"),
        ("Vendored UI: Inter 4.1", "assets/fonts/inter", "https://github.com/rsms/inter/tree/v4.1"),
    ]:
        texts = license_texts(ROOT / directory)
        if not texts:
            raise ValueError(f"Missing vendored UI notice: {title}")
        rows.append((title, "See upstream license below", source, texts))

    sections = ["Third-party dependency licenses for the locked microThings source\n"
                "Exact source releases: the package URLs below. Unmodified dependency source\n"
                "is available from those releases. Own source is covered by LICENSE; artwork\n"
                "and separately downloaded FFmpeg/WebView2 have their own notices.\n"
                "Optional/build-only packages may have metadata only when not installed on\n"
                "this platform. Reproduce with python scripts/third-party-licenses.py after\n"
                "cargo fetch --locked and npm ci.\n"]
    known = {}
    for title, license_id, source, texts in sorted(rows):
        sections.append(f"\n{'=' * 72}\n{title}\nLicense: {license_id}\nSource: {source}\n")
        for text in texts:
            digest = hashlib.sha256(text.encode()).hexdigest()
            if digest in known:
                sections.append(f"License text identical to: {known[digest]}\n")
            else:
                known[digest] = title
                sections.append(text + "\n")
    (ROOT / "THIRD-PARTY-LICENSES.txt").write_text("\n".join(sections), encoding="utf-8", newline="\n")
    print(f"Generated notices for {len(rows)} locked packages; {len(known)} distinct license texts.")


if __name__ == "__main__":
    generate()
