"""Check the public Git tree and export a standalone frontend from Git blobs."""

import argparse
import io
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "release/public-files.json"
FRONTEND = "10_frontend/"
CATALOG = "09_backend/src/smhai_backend/domains/student_education_articles.json"
CATALOG_DESTINATION = "src/services/student-education-articles.json"
FORBIDDEN_PARTS = {
    ".git", ".autonomous", ".venv", "__pycache__", "node_modules", "dist",
    "backups", "logs", "mysql-data", "test-results", "playwright-report",
}
PRIVATE_ROOTS = {"12_evaluation", "14_docs", "15_demo"}
PRIVATE_NAMES = {"agents.md", "claude.md", "audit-report.md"}
PRIVATE_SUFFIXES = {".bak", ".db", ".dump", ".har", ".log", ".pem", ".pfx", ".sqlite", ".sqlite3"}
CONTENT_RULES = {
    "private key block": re.compile(rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----"),
    "personal home path": re.compile(
        rb"(?i)(?:[a-z]:[\\/]+Users[\\/]+(?!<|example|user\b)[\w.-]+[\\/]|"
        rb"/(?:home|Users)/(?!example/|user/)[\w.-]+/)"
    ),
    "GitHub access token": re.compile(rb"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b"),
}


def git(*args, data=None):
    return subprocess.check_output(["git", "-C", str(ROOT), *args], input=data)


def entries(ref):
    if ref is None:
        records = git("ls-files", "--stage", "-z")
    else:
        tree = git("rev-parse", "--verify", "--end-of-options", f"{ref}^{{tree}}").decode().strip()
        records = git("ls-tree", "-r", "-z", tree)
    files = {}
    casefolded = set()
    for record in records.split(b"\0"):
        if not record:
            continue
        metadata, raw_path = record.split(b"\t", 1)
        mode, second, third = metadata.decode().split()
        path = raw_path.decode("utf-8")
        if path.casefold() in casefolded or mode not in {"100644", "100755"} or (ref is None and third != "0"):
            raise ValueError(f"Unsupported Git entry: {path}")
        casefolded.add(path.casefold())
        files[path] = second if ref is None else third
    return files


def blobs(files):
    requests = "".join(f"{oid}\n" for oid in files.values()).encode()
    stream = io.BytesIO(git("cat-file", "--batch", data=requests))
    for path in files:
        _, object_type, size = stream.readline().split()
        if object_type != b"blob":
            raise ValueError(f"Expected a Git blob: {path}")
        yield path, stream.read(int(size))
        if stream.read(1) != b"\n":
            raise ValueError(f"Incomplete Git blob: {path}")


def forbidden_path(value):
    path = PurePosixPath(value.lower())
    return (
        not path.parts or path.is_absolute() or "\\" in value or ".." in path.parts
        or any(":" in part or part.rstrip(" .") != part for part in path.parts)
        or path.parts[0] in PRIVATE_ROOTS
        or bool(FORBIDDEN_PARTS.intersection(path.parts))
        or "reports" in path.parts
        or path.name in PRIVATE_NAMES
        or path.suffix in PRIVATE_SUFFIXES
        or (path.name.startswith(".env") and path.name not in {".env.example", ".env.test.example"})
    )


def verify(files):
    if MANIFEST not in files:
        raise ValueError(f"Missing {MANIFEST}")
    raw = git("cat-file", "blob", files[MANIFEST])
    manifest = json.loads(raw)
    planned = manifest["system"]
    if manifest["version"] != 1 or planned != sorted(set(planned)) or MANIFEST not in planned:
        raise ValueError("Expected a sorted list of approved public files")
    approved = set(planned)
    issues = [
        *(f"Unapproved file: {path}" for path in sorted(files.keys() - approved)),
        *(f"Missing file: {path}" for path in sorted(approved - files.keys())),
        *(f"Private or generated path: {path}" for path in planned if forbidden_path(path)),
    ]
    if issues:
        raise ValueError("\n".join(issues))
    findings = []
    for path, content in blobs(files):
        if path == "scripts/public_release.py" or b"\0" in content[:8192]:
            continue
        for label, pattern in CONTENT_RULES.items():
            for match in pattern.finditer(content):
                line = content.count(b"\n", 0, match.start()) + 1
                findings.append(f"{path}:{line}: {label}")
    if findings:
        raise ValueError("\n".join(findings))


def export_frontend(files, destination):
    if CATALOG not in files or FRONTEND + CATALOG_DESTINATION in files:
        raise ValueError("Expected one canonical student education catalog")
    frontend = {path.removeprefix(FRONTEND): oid for path, oid in files.items() if path.startswith(FRONTEND)}
    frontend.update({CATALOG_DESTINATION: files[CATALOG], "SECURITY.md": files["SECURITY.md"]})
    destination = destination.resolve()
    if destination == ROOT or ROOT in destination.parents:
        raise ValueError("Export to a separate directory outside the system workspace")
    if destination.exists() and (not destination.is_dir() or any(destination.iterdir())):
        raise ValueError("The export directory must be empty")
    destination.mkdir(parents=True, exist_ok=True)
    for path, content in blobs(frontend):
        output = destination / path
        output.parent.mkdir(parents=True, exist_ok=True)
        with output.open("xb") as handle:
            handle.write(content)
    print(f"Exported {len(frontend)} frontend files")


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    check = commands.add_parser("verify")
    export = commands.add_parser("export-frontend")
    export.add_argument("destination", type=Path)
    for command in (check, export):
        source = command.add_mutually_exclusive_group()
        source.add_argument("--ref")
        source.add_argument("--index", action="store_true")
    args = cli.parse_args()
    try:
        files = entries(None if args.index else args.ref or "HEAD")
        verify(files)
        if args.command == "export-frontend":
            export_frontend(files, args.destination)
        else:
            print(f"Verified {len(files)} approved public files")
    except (OSError, subprocess.CalledProcessError, KeyError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
