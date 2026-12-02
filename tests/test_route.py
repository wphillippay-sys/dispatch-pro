import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROUTE = os.path.join(ROOT, "scripts", "route.py")
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import route  # noqa: E402


class RouteTest(unittest.TestCase):
    """The scorer the mod calls. The delegating itself is tested by
    `claude plugin test .`"""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.home = os.path.join(self.dir, "home")
        self.proj = os.path.join(self.dir, "proj")
        os.makedirs(os.path.join(self.home, ".claude"))
        os.makedirs(os.path.join(self.proj, ".claude"))

    def tearDown(self):
        shutil.rmtree(self.dir)

    def run_route(self, prompt):
        env = dict(os.environ, HOME=self.home)
        return subprocess.run([sys.executable, "-B", ROUTE],
                              input=json.dumps({"prompt": prompt, "cwd": self.proj}),
                              capture_output=True, text=True, env=env)

    def verdict(self, prompt):
        p = self.run_route(prompt)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)

    def quick(self, prompt):
        return self.verdict(prompt)["quick"]

    def config(self, name="dispatch-pro.json", where=None, **kw):
        with open(os.path.join(where or self.proj, ".claude", name), "w") as f:
            json.dump(kw, f)

    def test_simple_prompts_are_delegated(self):
        for p in ["where is the login handler defined?",
                  "run the tests and tell me what fails",
                  "fix the typo in README",
                  "rename getUser to fetchUser in api.ts"]:
            with self.subTest(p=p):
                self.assertTrue(self.quick(p))

    def test_hard_prompts_stay(self):
        for p in ["design a caching layer for the API",
                  "refactor the auth module to use sessions",
                  "why does the build fail on CI but not locally?",
                  "implement a feature for exporting reports to PDF",
                  "find and fix the race condition in the worker",
                  "find the file " + "x " * 300]:
            with self.subTest(p=p):
                self.assertFalse(self.quick(p))

    def test_overrides(self):
        self.assertFalse(self.quick("!big where is the config"))
        self.assertTrue(self.quick("!quick design the whole thing"))
        self.assertFalse(self.quick("  !big where is the config"))
        self.assertTrue(self.quick("  !quick design the whole thing"))

    def test_colon_overrides(self):
        self.assertFalse(self.quick("big: where is the config"))
        self.assertTrue(self.quick("quick: design the whole thing"))
        self.assertFalse(self.quick("  Big: where is the config"))
        self.assertTrue(self.quick("QUICK:design the whole thing"))

    def test_big_beats_a_high_score(self):
        self.assertTrue(self.quick("run the tests"))
        self.assertFalse(self.quick("big: run the tests"))
        self.assertFalse(self.quick("BIG:grep for TODO"))

    def test_colon_override_only_at_the_start(self):
        self.assertFalse(self.quick("design a quick: label"))
        self.assertTrue(self.quick("find the string big: in the config"))

    def test_colon_overrides_work_when_disabled(self):
        self.config(enabled=False)
        self.assertEqual(self.verdict("quick: run the tests"), {"quick": True, "show": True})
        self.assertFalse(self.quick("big: run the tests"))

    def test_prompts_that_need_the_chat_stay(self):
        for p in ["fix that typo in README.md",
                  "fix that typo in README.md please",
                  "find that function again and just show me where it is",
                  "run the tests again",
                  "rename it to fetchUser",
                  "can you just run it",
                  "show me that function, then list the files in the src folder",
                  "search for that string in src",
                  "find where we discussed the timeout",
                  "run the lint like before and show me the output",
                  "list what we changed in the config",
                  "grep for the other one in src",
                  "find all usages of that",
                  "read the file you just created",
                  "fix the typo in the docs too"]:
            with self.subTest(p=p):
                self.assertTrue(route.leans_on_chat(p))
                self.assertFalse(self.quick(p))

    def test_ordinary_prompts_are_not_taken_for_chat(self):
        for p in ["what does this file do",
                  "summarize this folder in one line",
                  "grep for TODO in this repo",
                  "find the file that defines the router",
                  "list the functions that use eval",
                  "find tests that do not clean up",
                  "check that the tests pass",
                  "check that README.md exists",
                  "find the config file and open it",
                  "where is the login handler defined?",
                  "run the tests and tell me what fails",
                  "rename getUser to fetchUser in api.ts",
                  "fix the typo in README",
                  "how long does it take to run the tests",
                  "show me the last commit",
                  "find lines above 100 characters",
                  "what is it that route.py exports"]:
            with self.subTest(p=p):
                self.assertFalse(route.leans_on_chat(p))

    def test_whole_prompt_is_checked(self):
        self.assertFalse(self.quick("find that function and list every file " + "under the source folder " * 3))

    def test_override_beats_chat_check(self):
        self.assertTrue(self.quick("quick: run the tests again"))

    def test_worker_cannot_edit_by_default(self):
        self.assertNotIn("edit", self.verdict("run the tests"))
        self.config(worker_can_edit="false")
        self.assertNotIn("edit", self.verdict("run the tests"))
        self.config(worker_can_edit=True)
        self.assertEqual(self.verdict("run the tests"), {"quick": True, "show": True, "edit": True})

    def test_slash_commands_ignored(self):
        self.assertFalse(self.quick("/run tests"))

    def test_disabled(self):
        self.config(enabled=False)
        self.assertEqual(self.verdict("run the tests"), {"quick": False, "show": False})
        self.assertEqual(self.verdict("!quick run the tests"), {"quick": True, "show": True})

    def test_threshold(self):
        self.config(threshold=10)
        self.assertFalse(self.quick("run the tests"))
        self.config(threshold=1)
        self.assertTrue(self.quick("summarize notes.md"))

    def test_hide_indicator(self):
        self.config(show_user=False)
        self.assertEqual(self.verdict("run the tests"), {"quick": True, "show": False})

    def test_has_its_own_config_file(self):
        self.config("dispatch.json", enabled=False)
        self.assertTrue(self.quick("run the tests"))

    def test_project_config_beats_personal(self):
        self.config(where=self.home, enabled=False)
        self.assertFalse(self.quick("run the tests"))
        self.config(enabled=True)
        self.assertTrue(self.quick("run the tests"))

    def test_unreadable_config_ignored(self):
        with open(os.path.join(self.proj, ".claude", "dispatch-pro.json"), "w") as f:
            f.write("{not json")
        self.assertTrue(self.quick("run the tests"))

    def test_bad_value_fails_so_the_mod_can_say_so(self):
        self.config(threshold="lots")
        p = self.run_route("run the tests")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("lots", p.stderr)


class PackageTest(unittest.TestCase):
    def read(self, *parts):
        with open(os.path.join(ROOT, *parts), "rb") as f:
            return f.read()

    def test_marketplace_installs_this_folder(self):
        market = json.loads(self.read(".claude-plugin", "marketplace.json"))
        plugin = json.loads(self.read(".claude-plugin", "plugin.json"))
        self.assertEqual([(p["name"], p["source"]) for p in market["plugins"]],
                         [(plugin["name"], "./")])

    def test_module_and_icon_exist(self):
        hooks = json.loads(self.read("hooks", "hooks.json"))
        for module in hooks["modules"]:
            self.assertTrue(os.path.isfile(os.path.join(ROOT, "hooks", module)))
        icon = self.read(".claude-plugin", "icon.png")
        self.assertEqual(icon[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(struct.unpack(">II", icon[16:24]), (512, 512))


if __name__ == "__main__":
    unittest.main()
