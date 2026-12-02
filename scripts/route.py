#!/usr/bin/env python3
"""Decides whether a prompt is simple enough for the Haiku worker.

Reads {"prompt": ..., "cwd": ...} on stdin, writes {"quick": bool, "show": bool},
plus "edit": true when the config lets the worker change files.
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
    "worker_can_edit": False,  # only a literal true gives the worker Edit and Write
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
]

# A prompt matching any of these only makes sense with the chat, so it stays on
# your model whatever its score. Checked against the whole prompt.
_VERB = (r"(?:fix|find|show|open|read|run|rename|delete|remove|update|change|move|explain|summari[sz]e|"
         r"format|reformat|list|grep|test|apply|add|undo|revert|check|do)")
_THING = r"(?:one|fix|change|answer|thing|suggestion|error|file|function|test|bug|command|approach)"
CHAT = [
    # said out loud
    r"\bagain\b",
    r"\b(like|as|same as) (before|above)\b",
    r"\bsame (thing|way)\b|\b(do|try|apply) the same\b|\bthe same (one|fix|change)\b",
    r"\b(we|you)( just| already)? (discussed|talked|said|did|made|changed|wrote|mentioned|suggested|found|created|edited)\b",
    r"\bwhat we\b",
    r"\b(mentioned|discussed|described|shown|said|from|like) (earlier|above|before)\b",
    r"\b(earlier|previous) (one|fix|change|answer|suggestion)\b",
    r"\bthe (other|last) (one|fix|change|answer|suggestion)\b",
    r"\b(error|message|output|code|list|one|fix|change) above\b",
    r"\b(that|those) (one|ones)\b|\bthis one\b",
    # "that typo", "in that folder": pointing back. Not "the file that ...",
    # and not "check that the tests pass".
    r"(?:^\W*|\b" + _VERB + r"(?: me| us)? |\b(?:in|on|of|to|with|from|for|about|at|into) )"
    r"(?:that|those)\b(?! (?:the|a|an|it|its|this|these|there|they|we|you|i|he|she|all|every|no|each|some|any|"
    r"my|our|your|their)\b)(?! [\w./-]+ (?:is|are|was|were|has|have|does|do|exists?|passe?s?|works?|builds?|"
    r"compiles?|returns?|contains?|runs?)\b)",
    # "fix it", "can you run them": nothing earlier in the prompt for "it" to mean
    r"^\W*(?:(?:please|now|also|then|and|ok|okay|can you|could you|just) )*" + _VERB + r" (?:it|them)\b",
    # "do this", "undo those": a bare pointer with no noun after it
    r"\b" + _VERB + r" (?:this|that|these|those)(?=\s*(?:$|[.,!?;:]|(?:too|also|please|now|instead|first)\b))",
    r"^\W*(?:what|where|how|why) (?:does|do|did|is|are|was) (?:it|that|they|those)\b(?! [\w./-]+)",
    r"\bthe other " + _THING + r"\b",
    r"\btoo\s*[.!?]*$",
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


def leans_on_chat(prompt):
    """True when the prompt points at a conversation the worker can't see."""
    text = " ".join(prompt.lower().split())
    return any(re.search(pat, text) for pat in CHAT)


def route(prompt, cfg):
    """Returns 'quick', 'main', or None (no opinion)."""
    stripped = prompt.strip()
    if stripped.startswith("!big") or stripped.lower().startswith("big:"):
        return "main"
    if stripped.startswith("!quick") or stripped.lower().startswith("quick:"):
        return "quick"
    if not cfg.get("enabled", True):
        return None
    if not stripped or stripped.startswith("/"):
        return None  # slash commands and empty prompts are not ours
    if len(stripped) > int(cfg.get("max_chars", 400)):
        return None
    if leans_on_chat(stripped):
        return None
    s, _ = score(stripped)
    return "quick" if s >= int(cfg.get("threshold", 2)) else None


def main():
    # Any error exits non-zero: the mod shows it and leaves the prompt alone.
    payload = json.load(sys.stdin)
    cfg = load_config(payload.get("cwd"))
    quick = route(payload.get("prompt") or "", cfg) == "quick"
    show = bool(cfg.get("show_user", True)) and (bool(cfg.get("enabled", True)) or quick)
    verdict = {"quick": quick, "show": show}
    if cfg.get("worker_can_edit") is True:
        verdict["edit"] = True
    json.dump(verdict, sys.stdout)


if __name__ == "__main__":
    main()
