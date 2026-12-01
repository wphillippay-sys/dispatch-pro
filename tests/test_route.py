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
