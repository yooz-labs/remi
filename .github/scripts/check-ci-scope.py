"""Exercise the shipped CI classifier and validate the workflow YAML."""

import json
import os
import py_compile
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

SCRIPT = Path(__file__).resolve().with_name("ci-scope.py")
ROOT = SCRIPT.parents[2]
WORKFLOWS = ROOT / ".github/workflows"
POLICY = runpy.run_path(str(SCRIPT))
OUTPUT_CHECK = runpy.run_path(str(SCRIPT.with_name("check-scope-output.py")))
OUTPUTS = set("lint typecheck root web signaling integration notices test relay relay_soak".split())
VALIDATOR_IF = "inputs.mode != 'classify' && steps.validation.outputs.validation_required != 'false'"


class UniqueLoader(yaml.SafeLoader):
    # GitHub uses YAML 1.2 booleans. Preserve keys like 'on' as strings.
    yaml_implicit_resolvers = {
        char: [(tag, regexp) for tag, regexp in rules if tag != "tag:yaml.org,2002:bool"]
        for char, rules in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }

    def construct_mapping(self, node, deep=False):
        result = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            if key in result:
                raise ValueError(f"duplicate YAML key {key!r} at {key_node.start_mark}")
            result[key] = self.construct_object(value_node, deep=deep)
        return result


UniqueLoader.add_implicit_resolver("tag:yaml.org,2002:bool", re.compile(r"^(?:true|false)$"), "tf")


def workflow(source):
    value = yaml.load(source, Loader=UniqueLoader)
    for name, job in value["jobs"].items():
        timeout = job.get("timeout-minutes")
        if type(timeout) is not int or not 1 <= timeout <= 360:
            raise ValueError(f"{name}: timeout-minutes must be an integer in 1..360")
    return value


def e2e_condition():
    node = yaml.compose((WORKFLOWS / "ci.yml").read_text(), Loader=UniqueLoader)
    for key in ("jobs", "e2e", "if"):
        node = next((value for name, value in node.value if name.value == key), None)
        if node is None:
            return None
    return node.start_mark if node.value == "false" else None


class Checks(unittest.TestCase):
    def test_workflows(self):
        workflows = {path.name: workflow(path.read_text()) for path in sorted((*WORKFLOWS.glob("*.yml"), *WORKFLOWS.glob("*.yaml")))}
        ci = workflows["ci.yml"]
        self.assertEqual(ci["on"]["pull_request"]["branches"], ["main", "develop", "epic/*"])
        names = {job["name"] for job in ci["jobs"].values()}
        self.assertTrue({"CI Scope", "CI Scope Validation", "Spelling", "Lint", "Type Check", "Test"} <= names)
        with self.assertRaisesRegex(ValueError, "duplicate YAML key"):
            workflow("jobs: {x: {timeout-minutes: 1, timeout-minutes: 2}}")
        for invalid in ("0", "361", "true", "'30'", "1.5", "null"):
            with self.subTest(timeout=invalid), self.assertRaisesRegex(ValueError, "timeout-minutes"):
                workflow(f"jobs: {{x: {{timeout-minutes: {invalid}}}}}")

    def test_actionlint(self):
        tool = os.environ.get("ACTIONLINT") or shutil.which("actionlint")
        if not tool:
            self.skipTest("actionlint not installed")
        result = subprocess.run(
            [tool, "-shellcheck=", "-format", "{{json .}}"], cwd=ROOT, capture_output=True, text=True, timeout=30,
        )
        findings = json.loads(result.stdout or "[]") or []
        self.assertFalse(result.stderr, result.stderr)
        if not findings:
            self.assertEqual(result.returncode, 0)
            return
        self.assertEqual(len(findings), 1, findings)
        self.assertEqual(result.returncode, 1)
        finding = findings[0]
        mark = e2e_condition()
        self.assertIsNotNone(mark, findings)
        self.assertEqual((ROOT / finding["filepath"]).resolve(), WORKFLOWS / "ci.yml")
        self.assertEqual(finding["kind"], "if-cond")
        self.assertEqual(finding["message"], 'constant expression "false" in condition. remove the if: section')
        self.assertEqual((finding["line"], finding["column"]), (mark.line + 1, mark.column + 1))

    def test_action(self):
        path = ROOT / ".github/actions/ci-scope/action.yml"
        action = yaml.load(path.read_text(), Loader=UniqueLoader)
        self.assertEqual(set(action["outputs"]), OUTPUTS)
        for key, definition in action["outputs"].items():
            self.assertEqual(definition["value"], f"${{{{ steps.scope.outputs.{key} }}}}")
        steps = action["runs"]["steps"]
        for name in ("Install pinned PyYAML", "Install pinned actionlint", "Verify classifier controls"):
            self.assertEqual(next(step for step in steps if step.get("name") == name)["if"], VALIDATOR_IF)
        self.assertEqual(next(step for step in steps if "setup-uv@" in step.get("uses", ""))["if"], VALIDATOR_IF)
        classify = next(step for step in steps if step.get("id") == "scope")
        self.assertEqual(classify["run"], "python3 .github/scripts/ci-scope.py")
        self.assertNotIn("env", classify)
        checker = next(step for step in steps if step.get("run", "").endswith("/check-scope-output.py"))
        self.assertEqual(checker["env"], {
            f"CI_SCOPE_{key.upper()}": f"${{{{ steps.scope.outputs.{key} }}}}" for key in OUTPUTS
        })

    def test_relay_reuse_exports(self):
        self.assertEqual(POLICY["GATES"], ("lint", "root", "web", "signaling", "integration", "notices", "test", "relay"))
        for name in ("classify", "validation_inventory", "validation_objects", "validation_needed"):
            self.assertTrue(callable(POLICY[name]), name)
        inventory = POLICY["validation_inventory"]("HEAD")
        entries = {oid: "blob" for _, oid in inventory.values()}
        objects = POLICY["validation_objects"](entries)
        self.assertEqual(objects.keys(), entries.keys())
        self.assertIn(".github/scripts/relay-soak-reuse.py", inventory)
        reader = SCRIPT.with_name("relay-soak-reuse.py")
        with tempfile.TemporaryDirectory() as scratch:
            py_compile.compile(str(reader), cfile=str(Path(scratch) / "relay.pyc"), doraise=True)
        self.assertTrue(callable(runpy.run_path(str(reader))["context"]))

    def test_output_check(self):
        self.assertEqual(set(OUTPUT_CHECK["OUTPUTS"]), OUTPUTS)
        check = OUTPUT_CHECK["validate"]
        off = dict.fromkeys(OUTPUTS, "false")
        check(off)
        check(dict.fromkeys(OUTPUTS, "true"))
        missing = {key: value for key, value in off.items() if key != "lint"}
        for invalid in (missing, {**off, "macos": "false"}, {**off, "lint": "False"}, {**off, "relay_soak": "true"}):
            with self.subTest(output=invalid), self.assertRaises(ValueError):
                check(invalid)


class GitChecks(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.folder = Path(scratch.name).resolve()
        self.repo = self.folder / "repo"
        self.repo.mkdir()
        self.env = {key: value for key, value in os.environ.items() if not key.startswith(("GIT_", "GITHUB_"))}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        self.event = self.folder / "event.json"
        self.git("init", "-q")
        self.git("config", "user.name", "CI fixture")
        self.git("config", "user.email", "ci-fixture@example.com")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, env=self.env, text=True, timeout=10).strip()

    def write(self, path, content):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)

    def commit(self, message="fixture"):
        self.git("add", "-A")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD")

    def cli(self, *args, **event_env):
        env = {key: value for key, value in self.env.items() if not key.startswith("GIT_")}
        return json.loads(subprocess.check_output(
            [sys.executable, str(SCRIPT), *args], cwd=self.repo, env={**env, **event_env}, text=True, timeout=10,
        ))

    def pr(self, base, head):
        self.event.write_text(json.dumps({"pull_request": {"base": {"sha": base}, "head": {"sha": head}}}))
        return dict(GITHUB_EVENT_NAME="pull_request", GITHUB_EVENT_PATH=str(self.event),
                    GITHUB_SHA=self.git("rev-parse", "HEAD"), GITHUB_WORKSPACE=str(self.repo))

    def test_path_matrix(self):
        full = OUTPUTS
        base = self.commit_empty()
        cases = {
            "README.md": set(), "docs/guide.md": set(), "docs/source.json": {"lint"}, "docs/script.ts": {"lint"},
            ".context/input.json": {"lint"}, ".context/rules.jsonc": {"lint"}, ".serena/note.md": set(),
            "docs/PROVISIONING.md": {"test"},
            "docs/agent-reference/profiles.md": {"test", "web", "typecheck"},
            ".context/decisions/0019-push-kind-mutability-asymmetry.md": {"test", "web", "typecheck"},
            "docs/relay-r7-gates.md": {"relay", "relay_soak"}, "docs/foo.test.ts": full,
            ".context/foo_spec.mts": full, "packages/native/foo.spec.jsx": full, "npm/example.test.js": full,
            "packages/native/View.swift": set(), "packages/native/fix.sh": set(), "packages/native/data.json": {"lint"},
            "packages/native/src.ts": {"lint"}, "packages/native/unknown.blob": full,
            "packages/web/src/App.tsx": {"typecheck", "web", "integration", "test", "relay", "relay_soak"},
            "packages/web/src/main.css": set(), "packages/web/src/assets/logo.svg": set(),
            "packages/web/src/assets/input.ts": {"typecheck", "web", "integration", "test", "relay", "relay_soak"},
            "packages/web/package.json": full, "packages/web/tsconfig.app.json": full, "packages/web/bunfig.toml": full,
            "packages/daemon/README.md": full, "packages/shared/src/index.ts": full, "packages/signaling/src/index.ts": full,
            ".github/workflows/future.yml": full, ".rules/testing.md": full, "unknown.bin": full,
        }
        head = base
        for path, expected in cases.items():
            with self.subTest(path=path):
                self.write(path, path)
                child = self.commit()
                self.assert_gates(self.cli("--base", head, "--head", child), expected)
                head = child
        # A rename into a skip prefix must still classify the removed source path.
        (self.repo / "unknown.bin").rename(self.repo / "docs/moved.md")
        self.assert_gates(self.cli("--base", head, "--head", self.commit()), full)

    def commit_empty(self):
        self.git("commit", "--allow-empty", "-qm", "empty root")
        return self.git("rev-parse", "HEAD")

    def assert_gates(self, result, expected):
        self.assertEqual({key: type(value) for key, value in result.items() if key != "reason"}, dict.fromkeys(OUTPUTS, bool))
        self.assertEqual({key for key in OUTPUTS if result[key]}, expected)

    def test_events_and_validation(self):
        for name in POLICY["REQUIRED_INPUTS"]:
            self.write(name, "# fixture\n")
        base = self.commit()
        self.write("docs/readme.md", "# docs")
        head = self.commit()
        env = self.pr(base, head)
        self.assert_gates(self.cli(**env), set())
        self.assertFalse(self.cli("--validation-needed", **env)["validation_required"])
        name = ".github/actions/ci-scope/action.yml"
        self.write(name, "# dirty action")
        self.assertTrue(self.cli("--validation-needed", **env)["validation_required"])
        self.git("restore", "--", name)
        self.write(".github/workflows/new.yml", "new")
        self.assertTrue(self.cli("--validation-needed", **env)["validation_required"])
        edited = self.commit()
        self.assertTrue(self.cli("--validation-needed", **self.pr(base, edited))["validation_required"])
        self.assert_gates(self.cli("--base", base, "--head", "f" * 40), OUTPUTS)
        self.assert_gates(self.cli("--base", base, "--head", base), OUTPUTS)
        self.event.write_text('{"pull_request": {}, "pull_request": {}}')
        self.assert_gates(self.cli(**env), OUTPUTS)
        self.assertTrue(self.cli("--validation-needed", **env)["validation_required"])
        for event in ("push", "schedule", "workflow_dispatch"):
            self.assert_gates(self.cli("--base", base, "--head", head, GITHUB_EVENT_NAME=event), OUTPUTS)
            self.assertTrue(self.cli("--validation-needed", GITHUB_EVENT_NAME=event)["validation_required"])

    def test_stable_bump(self):
        cli = "packages/daemon/src/cli.ts"
        self.write("package.json", '{"version":"1.2.3-dev.1","name":"fixture"}')
        self.write(cli, "return '1.2.3-dev.1'; // REMI_COMPILED_VERSION\n" * 2)
        before = self.commit()
        self.write("package.json", '{"version":"1.2.3","name":"fixture"}')
        self.write(cli, "return '1.2.3'; // REMI_COMPILED_VERSION\n" * 2)
        self.git("config", "user.name", "github-actions[bot]")
        self.git("config", "user.email", "github-actions[bot]@users.noreply.github.com")
        message = "chore: bump version to 1.2.3"
        after = self.commit(message)
        payload = {"ref": "refs/heads/main", "before": before, "after": after,
                   "forced": False, "head_commit": {"id": after, "message": message}}
        env = dict(GITHUB_EVENT_NAME="push", GITHUB_REF="refs/heads/main",
                   GITHUB_EVENT_PATH=str(self.event), GITHUB_SHA=after)
        self.event.write_text(json.dumps(payload))
        self.assertTrue(self.cli("--stable-bump", **env)["stable_bump"])
        self.event.write_text(json.dumps({**payload, "forced": True}))
        self.assertFalse(self.cli("--stable-bump", **env)["stable_bump"])
        self.git("reset", "--soft", before)
        self.write("package.json", '{"version":"1.2.3","name":"other"}')
        after = self.commit(message)
        self.event.write_text(json.dumps({**payload, "after": after, "head_commit": {"id": after, "message": message}}))
        self.assertFalse(self.cli("--stable-bump", **{**env, "GITHUB_SHA": after})["stable_bump"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
