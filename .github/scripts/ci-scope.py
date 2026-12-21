"""Select CI gates from the entire PR diff, or run every gate when unsure."""

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
from pathlib import Path

GATES = ("lint", "root", "web", "signaling", "integration", "notices", "test", "relay")
TYPECHECK = ("root", "web", "signaling", "integration", "notices")
LINT_EXTENSIONS = (".json", ".jsonc", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts")
NATIVE_EXTENSIONS = LINT_EXTENSIONS + (
    ".swift", ".plist", ".pbxproj", ".xcscheme", ".entitlements", ".xcworkspacedata",
    ".xcsettings", ".resolved", ".xcprivacy", ".h", ".m", ".md", ".sh", ".py",
    ".png", ".svg", ".jpg", ".jpeg", ".webp", ".pdf",
)
WEB_ASSETS = (".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".avif", ".woff2")
BUN_TEST = re.compile(r"[._](test|spec)\.[cm]?[jt]sx?\Z", re.IGNORECASE)
SHA = re.compile(r"[0-9a-f]{40}\Z")
FULL_PREFIXES = (
    "packages/daemon/", "packages/shared/", "packages/signaling/", "tests/",
    "patches/", "scripts/", "npm/", ".github/", ".rules/",
)
FULL_FILES = {"package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "biome.json"}
DOC_GATES = {
    "docs/PROVISIONING.md": ("test",),
    "docs/agent-reference/profiles.md": ("test", "web"),
    ".context/decisions/0019-push-kind-mutability-asymmetry.md": ("test", "web"),
    "docs/relay-r7-gates.md": ("relay",),
}
METADATA = {"CHANGELOG", "CHANGELOG.md", "_typos.toml", ".dockerignore", ".gitignore", ".gitattributes"}
VALIDATOR_PATHS = (".github/workflows/", ".github/actions/ci-scope/", ".github/scripts/")
ACTIONLINT_CONFIG = ".github/actionlint.yaml"
REQUIRED_INPUTS = {
    ".github/workflows/ci.yml", ".github/workflows/relay-r7.yml",
    ".github/actions/ci-scope/action.yml", ".github/scripts/ci-scope.py",
    ".github/scripts/check-ci-scope.py", ".github/scripts/check-scope-output.py",
    ".github/scripts/relay-soak-reuse.py",
}
INPUT_ERRORS = (subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError, RuntimeError)


def git(*args, **kwargs):
    return subprocess.check_output(
        ["git", *args], stderr=subprocess.PIPE, timeout=15,
        env={**os.environ, "GIT_NO_REPLACE_OBJECTS": "1", "GIT_NO_LAZY_FETCH": "1"}, **kwargs,
    )


def nul_records(raw):
    if not raw:
        return []
    if not raw.endswith(b"\0"):
        raise ValueError("incomplete Git output")
    return raw[:-1].split(b"\0")


def read_path(raw):
    path = raw.decode()
    if any(part in {"", ".", ".."} for part in path.split("/")) or re.search(r"[\x00-\x1f\x7f]", path):
        raise ValueError("invalid Git path")
    return path


def load_json(raw):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("duplicate JSON key")
        return result

    def invalid_constant(value):
        raise ValueError(f"invalid JSON constant {value}")

    return json.loads(raw, object_pairs_hook=unique, parse_constant=invalid_constant)


def event_payload():
    return load_json(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())


def pr_refs():
    pr = event_payload()["pull_request"]
    return pr["base"]["sha"], pr["head"]["sha"]


def valid_refs(*refs):
    return all(isinstance(ref, str) and SHA.fullmatch(ref) for ref in refs)


def changed_paths(base, head):
    raw = git("diff", "--no-ext-diff", "--no-renames", "--no-relative",
              "--ignore-submodules=none", "--name-only", "-z", base, head, "--")
    return [read_path(path) for path in nul_records(raw)]


def output(selected, reason):
    return {
        **{gate: gate in selected for gate in GATES},
        "typecheck": any(gate in selected for gate in TYPECHECK),
        "relay_soak": "relay" in selected,
        "reason": reason,
    }


def gates_for(path):
    if BUN_TEST.search(path) or path in FULL_FILES or path.startswith(FULL_PREFIXES):
        return GATES
    if path in DOC_GATES:
        return DOC_GATES[path]
    lint = ("lint",) if path.endswith(LINT_EXTENSIONS) else ()
    if path.startswith("packages/native/"):
        return lint if path.endswith(NATIVE_EXTENSIONS) else GATES
    if path.startswith("packages/web/"):
        name = path.rsplit("/", 1)[-1]
        if name == "package.json" or "tsconfig" in name or "bunfig" in name:
            return GATES
        if (path.startswith("packages/web/src/") and path.endswith(".css")) or (
            path.startswith("packages/web/src/assets/") and path.endswith(WEB_ASSETS)
        ):
            return ()
        return ("web", "integration", "test", "relay")
    if (path.startswith(("docs/", ".context/", ".serena/")) or
            path.endswith(".md") or path in METADATA):
        return lint
    return GATES


def classify(base, head):
    try:
        if valid_refs(base, head):
            merge_base = git("merge-base", base, head).decode().strip()
            paths = changed_paths(merge_base, head)
            if paths:
                return output({gate for path in paths for gate in gates_for(path)},
                              f"Classified complete PR diff ({len(paths)} paths)")
    except INPUT_ERRORS:
        pass
    return output(GATES, "PR diff unavailable or empty; running all gates")


def validation_inventory(ref):
    if ref != "HEAD" and not valid_refs(ref):
        raise ValueError("invalid validator ref")
    raw = git("ls-tree", "-r", "-z", ref, "--", *VALIDATOR_PATHS, ACTIONLINT_CONFIG)
    inventory = {}
    for entry in nul_records(raw):
        header, path = entry.split(b"	", 1)
        mode, kind, oid = header.decode().split()
        path = read_path(path)
        if mode not in {"100644", "100755"} or kind != "blob" or not valid_refs(oid) or path in inventory:
            raise ValueError("invalid validator tree entry")
        inventory[path] = (mode, oid)
    if not REQUIRED_INPUTS <= inventory.keys():
        raise ValueError("missing validator inputs")
    return inventory


def validation_objects(objects):
    if any(kind not in {"blob", "commit"} or not valid_refs(oid) for oid, kind in objects.items()):
        raise ValueError("invalid object request")
    raw = git("cat-file", "--batch", input="".join(f"{oid}\n" for oid in objects).encode())
    stream = io.BytesIO(raw)
    contents = {}
    for oid, kind in objects.items():
        found, found_kind, size = stream.readline().decode().split()
        if (found, found_kind) != (oid, kind) or not size.isdecimal() or int(size) > 8 * 1024 * 1024:
            raise ValueError("unreadable validator object")
        content = stream.read(int(size))
        header = f"{kind} {size}\0".encode()
        if len(content) != int(size) or stream.read(1) != b"\n" or hashlib.sha1(header + content).hexdigest() != oid:
            raise ValueError("invalid validator object")
        contents[oid] = content
    if stream.read():
        raise ValueError("unexpected validator object data")
    return contents


def validation_needed(base=None, head=None):
    full = {"validation_required": True, "reason": "Running full validator checks"}
    if (os.environ.get("GITHUB_EVENT_NAME") != "pull_request" or
            any(key.startswith("GIT_") for key in os.environ)):
        return full
    try:
        left, right = pr_refs()
        checkout = os.environ["GITHUB_SHA"]
        workspace = Path(os.environ["GITHUB_WORKSPACE"]).resolve(strict=True)
        if (not valid_refs(left, right, checkout) or base not in (None, left) or head not in (None, right) or
                workspace != Path.cwd() or Path(git("rev-parse", "--show-toplevel").decode().strip()) != workspace or
                git("rev-parse", "HEAD", "--is-shallow-repository").decode().split() != [checkout, "false"]):
            return full
        merge_base = git("merge-base", left, right).decode().strip()
        refs = {left, right, checkout, merge_base}
        if checkout != right:
            parents = git("rev-list", "--parents", "-n", "1", checkout).decode().split()
            if len(parents) != 3 or parents[0] != checkout or parents[2] != right:
                return full
            git("merge-base", "--is-ancestor", left, parents[1])
            refs.add(parents[1])
        inventory = validation_inventory(checkout)
        if any(validation_inventory(ref) != inventory for ref in refs - {checkout}):
            return full
        if git("ls-files", "--others", "-z", "--", *VALIDATOR_PATHS, ACTIONLINT_CONFIG):
            return full
        objects = validation_objects({oid: "blob" for _, oid in inventory.values()})
        for name, (mode, oid) in inventory.items():
            path = workspace / name
            if (path.resolve(strict=True) != path or not path.is_file() or
                    bool(path.stat().st_mode & 0o111) != (mode == "100755") or path.read_bytes() != objects[oid]):
                return full
        return {"validation_required": False, "reason": "PR and checkout validator inputs match"}
    except INPUT_ERRORS:
        return full


def is_duplicate_stable_bump():
    if (os.environ.get("GITHUB_EVENT_NAME") != "push" or
            os.environ.get("GITHUB_REF") != "refs/heads/main"):
        return False
    try:
        event = event_payload()
        before, after = event["before"], event["after"]
        if (event["ref"] != "refs/heads/main" or event["forced"] is not False or
                not valid_refs(before, after) or
                after != os.environ["GITHUB_SHA"] or event["head_commit"]["id"] != after or
                git("rev-parse", "HEAD").decode().strip() != after or
                git("rev-list", "--parents", "-n", "1", after).decode().split() != [after, before]):
            return False
        author, email, committer, commit_email, message = git(
            "show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce%x00%B", after).decode().split("\0")
        bot = "github-actions[bot]"
        bump = re.fullmatch(r"chore: bump version to ([0-9]+\.[0-9]+\.[0-9]+)", message.rstrip("\n"))
        if (not bump or event["head_commit"]["message"] != bump[0] or author != bot or committer != bot or
                email != f"{bot}@users.noreply.github.com" or commit_email != email):
            return False
        package, cli = "package.json", "packages/daemon/src/cli.ts"
        if (git("diff", "--no-ext-diff", "--no-renames", "--name-status", "-z",
                before, after).split(b"\0") != [b"M", package.encode(), b"M", cli.encode(), b""] or
                git("diff", "--no-ext-diff", "--no-renames", "--summary", before, after)):
            return False
        version = bump[1]
        old_package = load_json(git("show", f"{before}:{package}"))
        new_package = load_json(git("show", f"{after}:{package}"))
        old_version = old_package["version"]
        if (new_package["version"] != version or
                not re.fullmatch(re.escape(version) + r"-dev\.[0-9]+", old_version)):
            return False
        old_package["version"] = version
        old_cli = git("show", f"{before}:{cli}")
        old_line = f"return '{old_version}'; // REMI_COMPILED_VERSION".encode()
        new_line = f"return '{version}'; // REMI_COMPILED_VERSION".encode()
        return (old_cli.count(old_line) == 2 and old_cli.replace(old_line, new_line) ==
                git("show", f"{after}:{cli}") and
                json.dumps(old_package, sort_keys=True, allow_nan=False) ==
                json.dumps(new_package, sort_keys=True, allow_nan=False))
    except INPUT_ERRORS:
        return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base")
    parser.add_argument("--head")
    parser.add_argument("--validation-needed", action="store_true")
    parser.add_argument("--stable-bump", action="store_true")
    args = parser.parse_args()
    event = os.environ.get("GITHUB_EVENT_NAME")
    if args.stable_bump:
        result = {"stable_bump": is_duplicate_stable_bump()}
    elif args.validation_needed:
        result = validation_needed(args.base, args.head)
    elif event == "pull_request" or (event is None and (args.base is not None or args.head is not None)):
        try:
            refs = pr_refs() if event else (args.base, args.head)
            if (args.base not in (None, refs[0])) or (args.head not in (None, refs[1])):
                raise ValueError("explicit refs differ from event")
            result = classify(*refs)
        except INPUT_ERRORS:
            result = output(GATES, "Malformed PR event; running all gates")
    else:
        result = output(GATES, "Non-PR event; running all gates")
    print(json.dumps(result, sort_keys=True))
    if target := os.environ.get("GITHUB_OUTPUT"):
        with open(target, "a") as stream:
            for key, value in result.items():
                if type(value) is bool:
                    stream.write(f"{key}={str(value).lower()}\n")
    if target := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(target, "a") as stream:
            if result.get("stable_bump"):
                stream.write("Skipped duplicate CI for the version-only stable bump.\n")
            elif "reason" in result:
                stream.write(result["reason"] + "\n")


if __name__ == "__main__":
    main()
