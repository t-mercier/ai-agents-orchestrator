#!/usr/bin/env python3
"""Tests for the ao_skill_guard hook. Run: python3 hooks/test_ao_skill_guard.py"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ao_skill_guard as G  # noqa: E402


def edit(path, tool="Edit"):
    key = "notebook_path" if tool == "NotebookEdit" else "file_path"
    return {"tool_name": tool, "tool_input": {key: path}}


class TestGuard(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()

    def p(self, *parts):
        return os.path.join(self.root, *parts)

    def test_denies_a_write_inside_an_app_skill(self):
        for tool in G.TOOLS:
            reason = G.decide(edit(self.p("skills", "save-session", "SKILL.md"), tool), self.root)
            self.assertIn("/ao:save-session", reason, tool)
            self.assertIn("NEW skill", reason)
            self.assertIn("~/.claude/skills/save-session-mine/", reason)

    def test_the_rest_of_the_plugin_is_covered_too(self):
        for sub in ("skills/lib/aoconfig.py", "hooks/ao_autosave.py", ".claude-plugin/plugin.json", ".ao-plugin-bundle"):
            reason = G.decide(edit(self.p(*sub.split("/"))), self.root)
            self.assertIsNotNone(reason, sub)
            self.assertNotIn("NEW skill", reason, sub)

    def test_allows_everything_outside_the_plugin(self):
        self.assertIsNone(G.decide(edit(os.path.expanduser("~/.claude/skills/save-session/SKILL.md")), self.root))
        self.assertIsNone(G.decide(edit("/tmp/repo/skills/save-session/SKILL.md"), self.root))

    # A sibling folder whose name merely starts with the root must not match.
    def test_prefix_of_the_root_is_not_inside_it(self):
        self.assertIsNone(G.decide(edit(self.root + "-other/skills/save-session/SKILL.md"), self.root))

    def test_read_tools_are_ignored(self):
        self.assertIsNone(G.decide({"tool_name": "Read", "tool_input": {"file_path": self.p("skills", "route", "SKILL.md")}}, self.root))
        self.assertIsNone(G.decide({"tool_name": "Bash", "tool_input": {"command": "cat x"}}, self.root))

    def test_tilde_paths_resolve(self):
        home = os.path.expanduser("~")
        if not self.root.startswith(home):
            self.skipTest("temp dir not under HOME")
        rel = "~" + self.root[len(home):]
        self.assertIsNotNone(G.decide(edit(rel + "/skills/route/SKILL.md"), self.root))

    def test_the_default_folder_is_the_apps_plugin(self):
        self.assertEqual(G.PLUGIN_DIR, "~/.config/ai-agents-orchestrator/plugin")

    def test_junk_payload_is_quiet(self):
        self.assertIsNone(G.decide({}, self.root))
        self.assertIsNone(G.decide({"tool_name": "Edit", "tool_input": {}}, self.root))


if __name__ == "__main__":
    unittest.main()
