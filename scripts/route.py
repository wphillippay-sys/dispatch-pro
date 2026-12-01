#!/usr/bin/env python3
"""Decides whether a prompt is simple enough for the Haiku worker.

Reads {"prompt": ..., "cwd": ...} on stdin, writes {"quick": bool, "show": bool}.
Config: ~/.claude/dispatch-pro.json, then <project>/.claude/dispatch-pro.json.
The scoring rules come from the dispatch plugin in wphillippay-sys/claude-code-mods.

Standard library only. Python 3.9+.
"""
import json
import os
import re
import sys

DEFAULTS = {
    "enabled": True,
    "threshold": 2,          # score >= threshold goes to Haiku
    "max_chars": 400,        # long prompts are rarely grunt work
    "show_user": True,       # show who answered
}

SIMPLE = [
    (r"^\s*(where|which file|what file)\b", 2),
    (r"\b(find|locate|search for|grep|look up|list)\b", 2),
    (r"\b(run|rerun)\s+(the\s+)?(tests?|build|lint|linter|formatter|typecheck)\b", 3),
    (r"\b(typo|spelling|rename|reformat|format|bump (the )?version|add a comment|remove (the )?comment)\b", 2),
    (r"\b(summari[sz]e|tl;?dr|what does|what's in|show me|read)\b", 1),
    (r"\b(one|single|this) (line|file|function)\b", 1),
    (r"\b(quick|small|tiny|simple|just)\b", 1),
]

HARD = [
    (r"\b(design|architect|architecture|plan|strategy|approach|trade-?offs?)\b", 3),
    (r"\b(refactor|rewrite|migrate|overhaul|redesign|from scratch)\b", 3),
    (r"\b(debug|why (is|does|did|isn't|doesn't)|root cause|figure out|investigate|race condition|deadlock|leak)\b", 3),
    (r"\b(implement|build|create|add)\b.*\b(feature|system|service|api|endpoint|auth|integration)\b", 3),
    (r"\b(security|vulnerab|performance|optimi[sz]e|scal(e|ing))\b", 2),
    (r"\b(all|every|entire|whole|across)\b", 2),
    (r"\b(review|critique|improve|best way|should (i|we))\b", 2),
    (r"\b(it|that|this|the same|again|like before|what we)\b.{0,20}$", 1),  # leans on chat history
]


def load_config(cwd):
    cfg = dict(DEFAULTS)
    for root in (os.path.expanduser("~"), cwd or os.getcwd()):
        try:
            with open(os.path.join(root, ".claude", "dispatch-pro.json"), "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                cfg.update(data)
        except (OSError, ValueError):
            pass
    return cfg


def score(prompt):
    """Positive = simple, negative = hard. Returns (score, reasons)."""
    text = prompt.lower()
    s, why = 0, []
    for pat, w in SIMPLE:
        if re.search(pat, text):
            s += w
            why.append("+%d %s" % (w, pat))
    for pat, w in HARD:
        if re.search(pat, text):
            s -= w
            why.append("-%d %s" % (w, pat))
    return s, why


def route(prompt, cfg):
    """Returns 'quick', 'main', or None (no opinion)."""
    stripped = prompt.strip()
    if stripped.startswith("!big"):
        return "main"
    if stripped.startswith("!quick"):
        return "quick"
    if not cfg.get("enabled", True):
        return None
    if not stripped or stripped.startswith("/"):
        return None  # slash commands and empty prompts are not ours
    if len(stripped) > int(cfg.get("max_chars", 400)):
        return None
    s, _ = score(stripped)
    return "quick" if s >= int(cfg.get("threshold", 2)) else None


def main():
    # Any error exits non-zero: the mod shows it and leaves the prompt alone.
    payload = json.load(sys.stdin)
    cfg = load_config(payload.get("cwd"))
    quick = route(payload.get("prompt") or "", cfg) == "quick"
    show = bool(cfg.get("show_user", True)) and (bool(cfg.get("enabled", True)) or quick)
    json.dump({"quick": quick, "show": show}, sys.stdout)


if __name__ == "__main__":
    main()
