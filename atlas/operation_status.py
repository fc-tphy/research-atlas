"""Compact display hints. Keep the original exit code and full receipt unchanged."""
import ast
import re
import shlex

_PYTHON = re.compile(r"(?:^|/)python(?:3(?:\.\d+)?)?$")
_MISSING = re.compile(r"ModuleNotFoundError: No module named ['\"]([^'\"]+)['\"]")
_CHECK = {"which", "whereis", "type", "test", "[", "grep", "rg"}


def _probe(command):
    """Identify lookup/import checks, not general scripts which happened to import a module."""
    if not isinstance(command, str) or not command or len(command) > 4096:
        return None
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|<>")
        lexer.whitespace_split = True
        tokens = list(lexer)
        if not tokens or any(t in {"&&", "||", "|", "&", "<", ">"} for t in tokens):
            return None
        while ";" in tokens:
            index = tokens.index(";")
            if not index or (tokens[0] not in {"which", "pwd", "type"} and tokens[:2] not in
                             (["command", "-v"], ["command", "-V"])):
                return None
            tokens = tokens[index+1:]
        if not tokens:
            return None
        if (tokens[0] in ("ls", "/bin/ls") and len(tokens) > 1
                and re.fullmatch(r"-[aldA]*d[aldA]*", tokens[1])
                and not any(ch in command for ch in "\n\r`$;&|<>")):
            return "ls"
        if tokens[0] in _CHECK:
            return tokens[0]
        if tokens[:2] in (["command", "-v"], ["command", "-V"]):
            return "command"
        if not _PYTHON.search(tokens[0]) or "-c" not in tokens:
            return None
        idx = tokens.index("-c")
        if idx + 2 != len(tokens):
            return None
        tree = ast.parse(tokens[-1])
        modules = []
        for node in tree.body:
            if isinstance(node, ast.Import):
                modules.extend(m.name for m in node.names)
            elif isinstance(node, ast.ImportFrom):
                modules.append(node.module)
            elif not (isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) and
                      isinstance(node.value.func, ast.Name) and node.value.func.id == "print" and
                      not any(isinstance(arg, ast.Call) for arg in ast.walk(node.value) if arg is not node.value)):
                return None
        return modules or None
    except (ValueError, SyntaxError, RecursionError):
        return None


def annotate(entry, result, failures):
    if (entry["kind"] == "tool_error" and entry.get("name") in
            ("git_workspace","forge_request","online_request","site_browser","read_web_page")
            and entry.get("error") in ("Sign in again in Accounts & websites.",
                                       "Connect this website in Accounts & websites before using its browser session.")):
        entry.pop("error")
        entry.update(outcome="authentication", auth_hint="login")
        return
    if (entry.get("name") == "git_workspace" and entry["kind"] == "tool_error"
            and entry.get("error") == "Open the repository root or initialize it first"):
        # Old releases reported a missing repository as a tool exception.
        entry.pop("error")
        entry["outcome"] = "not_repository"
        return
    if not isinstance(result, dict) or entry["kind"] != "tool":
        return
    name = entry["name"]
    if name in ("git_workspace", "forge_request", "online_request", "site_browser", "atlas_ui") or (
            name == "read_web_page" and result.get("service") == "browser"):
        entry.update(action=result.get("action"), service=result.get("service"), target=result.get("target"))
        if name == "git_workspace" and result.get("status") == "not_repository":
            entry["outcome"] = "not_repository"
            return
        if result.get("http") == 401 or result.get("loginRequired") or result.get("authorization") == "Reconnect the account in Accounts & websites.":
            entry["outcome"] = "authentication"
            entry["auth_hint"] = result.get("authentication") or "login"
            return
    if result.get("status") in ("declined", "not_executed"):
        entry["outcome"] = result["status"]
        return
    if result.get("status") in ("error", "failed", "started"):
        entry["error"] = str(result.get("message") or str(result.get("output", "")).strip().split("\n")[-1] or
                             result["status"])[:180]
    if name not in ("run_workspace_command", "use_local_path") or "exit_code" not in result:
        return
    cmd = entry.get("command", "")
    if result.get("interpreter"):
        entry["interpreter"] = result["interpreter"]
    probe = _probe(cmd)
    code = result["exit_code"]
    if code:
        output = str(result.get("output") or "")
        entry["error"] = "exit " + str(code)
        if probe == "ls":
            if (code in (1, 2) and not result.get("interrupted") and not result.get("truncated")
                    and output.strip() and all(re.fullmatch(r"(?:/bin/)?ls: .+: No such file or directory", line)
                                               for line in output.strip().splitlines())):
                entry.pop("error")
                entry["outcome"] = "empty"
                return
            probe = None
        if probe and code == 1 and not result.get("interrupted"):
            entry["outcome"] = "check"
        if probe in ("rg", "grep") and code == 1 and not output.strip():
            entry.pop("error")
            entry["outcome"] = "empty"
            return
        if missing := _MISSING.search(output):
            entry["missing_module"] = missing.group(1)
        if cmd:
            failures.setdefault(("cmd", cmd), []).append(entry)
        if isinstance(probe, list) and missing and missing.group(1) in probe:
            failures.setdefault(("import", missing.group(1)), []).append(entry)
    elif cmd and not result.get("interrupted") and not entry.get("error"):
        keys = [("cmd", cmd)]
        if isinstance(probe, list):
            keys.extend(("import", module) for module in probe)
        for key in keys:
            for prior in failures.pop(key, []):
                if prior.get("outcome") != "recovered":
                    prior.update(outcome="recovered", recovered_by=entry["cursor"])
