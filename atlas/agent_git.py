"""Structured Git operations in authorized project roots. No model-supplied shell."""
import base64
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from . import linked_tools, module_chat, research_access, research_locations, research_space
from .store import AtlasError, data_dir, data_path, require, sha

READ = {"status", "branches", "log", "diff", "conflicts", "remotes"}
SYNC = {"fetch", "pull", "push"}
BRANCH = {"create_branch", "switch", "rename_branch", "delete_branch", "merge"}
BASE = {"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "LC_ALL": "en_US.UTF-8",
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0",
        "GIT_LITERAL_PATHSPECS": "1", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_OPTIONAL_LOCKS": "0",
        "GIT_EDITOR": "false", "GIT_MERGE_AUTOEDIT": "no", "GIT_ALLOW_PROTOCOL": "https"}
OPTIONS = ["--no-pager", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
           "-c", "credential.helper=", "-c", "http.followRedirects=false", "-c", "http.sslVerify=true",
           "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "submodule.recurse=false",
           "-c", "commit.gpgSign=false", "-c", "push.gpgSign=false", "-c", "protocol.file.allow=never"]


def _root(c, s, data, write):
    pid = data.get("project")
    binding = None
    if data.get("directory"):
        root = research_locations.location(data["directory"])
        require(not root.is_relative_to(data_dir()), "Select an external project folder", 403)
        b = research_locations.snapshot_binding(c, s)
        owner = research_locations.owner(s)
        g = research_locations.eligible(c, owner, b, root, True, write, "")
        require(g and g["scope"] != "once" and g["directory"], "Grant this folder access in AI permissions first", 403)
        for rule in research_locations.visible(c, owner, b):
            path = Path(rule["path"])
            if path.is_relative_to(root) and rule["scope"] != "once":
                require(research_locations.eligible(c, owner, b, path, True, write, ""),
                        "A nested path has restricted access", 403)
    elif pid and pid != s.get("workspace_id"):
        kind, root = linked_tools.resolve(c, s, pid, "", write=write, directory=True)
        if kind == "research":
            binding = research_space.binding(c, pid)
    elif s.get("research_folder") and s["workspace_type"] == "research":
        binding = research_access.snapshot_binding(c, s)
        root = research_space.path_for(c, s["workspace_id"], write=write)
    else:
        root = module_chat.active_folder(c, s, write=write) or module_chat.folder(s["workspace_type"])
        require(not research_access.shared_exclusions(c, root), "Select a project folder for Git", 403)
    if binding:
        policy = research_access.policy(binding)
        for path in ("", *policy["rules"]):
            research_access.check(binding, path)
            if write:
                research_access.check(binding, path, write=True)
    require(root.is_dir() and root.resolve() == root and not data_dir().is_relative_to(root),
            "Select a project folder that does not contain the Atlas library", 403)
    return root


def _ref(value):
    require(isinstance(value, str) and re.fullmatch(r"[\w][\w./-]{0,200}", value)
            and ".." not in value and all(p and not p.startswith(".") and not p.endswith((".", ".lock"))
                                         for p in value.split("/")), "Invalid branch or remote")
    return value


def _url(url):
    require(isinstance(url, str) and re.fullmatch(r"(https://[A-Za-z0-9.-]+(?::[0-9]+)?/|git@[A-Za-z0-9.-]+:|ssh://git@[A-Za-z0-9.-]+(?::[0-9]+)?/)[\w./~-]+", url)
            and ".." not in url and not url.startswith("git@-"), "Use a credential-free HTTPS or git@host SSH URL")
    return url


def _config(exe, git):
    # Check repository configuration before invoking a command that loads it.
    for name in ("config", "HEAD", "index", "refs", "objects", "logs", "hooks", "info",
                 "objects/info", "objects/pack"):
        require(not (git / name).is_symlink(), "Linked Git metadata is unsupported", 403)
    for name in ("commondir", "config.worktree", "objects/info/alternates", "objects/info/http-alternates"):
        require(not os.path.lexists(git / name), "Use a standalone repository", 403)
    cfg = git / "config"
    require(cfg.is_file() and cfg.stat().st_size < 2**20, "Invalid Git configuration")
    proc = subprocess.run([exe, "config", "--file", str(cfg), "--no-includes", "--null", "--list"],
                          env=BASE, stdin=subprocess.DEVNULL, capture_output=True)
    require(proc.returncode == 0, "Invalid Git configuration")
    remotes, identity = {}, {}
    for item in proc.stdout.decode("utf-8", "replace").split("\0"):
        if not item:
            continue
        key, _, value = item.partition("\n")
        field = key.lower()
        if field in ("user.name", "user.email"):
            identity[field] = value
        require(not field.startswith(("include.", "includeif.", "url.", "filter.", "credential.",
                    "http.", "https.", "protocol.", "diff.", "merge.", "gpg.", "tar.", "pager.",
                    "fsck.", "init.", "uploadpack.", "receive.", "submodule.", "core.sshcommand",
                    "core.worktree", "core.gitproxy", "core.attributesfile", "core.excludesfile", "core.alternaterefscommand",
                    "extensions.", "interactive.", "push.pushoption")) and not field.endswith(
                        (".uploadpack", ".receivepack", ".proxy", ".vcs", ".promisor", ".mergeoptions")),
                "Review unsupported Git setting: " + key, 403)
        m = re.fullmatch(r"remote\.(.+)\.(url|pushurl)", key)
        if m:
            entry = remotes.setdefault(m[1], {})
            require(m[2] not in entry, "Multiple URLs for one remote are unsupported")
            entry[m[2]] = value
    return remotes, identity


def _author_config(plan):
    """Use only the two ordinary Git identity fields, never global hooks or URL rewrites."""
    config = dict(plan["extra"])
    if plan["request"]["action"] not in ("commit", "merge", "pull"):
        return config
    env = {**BASE, "HOME": str(Path.home())}
    del env["GIT_CONFIG_GLOBAL"]
    for key in ("user.name", "user.email"):
        if key in config or key in plan["local_identity"]:
            continue
        proc = subprocess.run([plan["exe"], "config", "--global", "--no-includes", "--get", key],
                              cwd=plan["root"], env=env, stdin=subprocess.DEVNULL, capture_output=True)
        value = proc.stdout.decode("utf-8", "replace").strip()
        if not proc.returncode and value and value.isprintable():
            config[key] = value
    return config


def _paths(root, values):
    require(isinstance(values, list) and values, "Specify an array of individual file paths")
    for value in values:
        require(isinstance(value, str) and not any(ord(ch) < 32 for ch in value), "Invalid file path")
        path = Path(value)
        require(path.parts and not path.is_absolute() and not any(p.casefold() in
                {"..", ".git", ".atlas", ".atlas-trash", "atlas-project.id"} for p in path.parts)
                and (root / path).resolve().is_relative_to(root) and not (root / path).is_dir(),
                "Use individual project file paths")
    return values


def repo_identity(root):
    st = root.stat()
    git = root / ".git"
    return [st.st_dev, st.st_ino, git.stat().st_ino if git.exists() else 0]


def sync_target(root, action, url, branch):
    url = _url(url)
    branch = _ref(branch) if branch or action != "fetch" else ""
    target = str(root) + "\n" + url + (" · " + branch if branch else "")
    return target, ["none", "git-token"] if url.startswith("https://") else ["none"]


def plan(c, s, action, data):
    exe = shutil.which("git", path=BASE["PATH"])
    require(exe, "Git is not installed", 424)
    root = _root(c, s, data, action not in READ)
    git = root / ".git"
    remotes, local_identity = {}, {}
    if action == "init":
        require(not os.path.lexists(git), "A repository already exists here")
    elif action in READ and not os.path.lexists(git):
        return {"observation": {
            "status": "not_repository", "service": "git", "action": action, "target": str(root),
            "message": "No .git in this folder. No Git command ran. Only initialize if explicitly requested. "
                       "Do not repeat this check with a shell. For a website, check site_browser accounts.",
        }}
    else:
        require(os.path.lexists(git), "This folder is not a Git repository. Select a repository before making changes.")
        require(git.is_dir() and not git.is_symlink(), "Use a standalone repository without linked Git metadata")
        remotes, local_identity = _config(exe, git)
    branch = data.get("branch")
    paths = data.get("paths", [])
    commands, extra = [], {}
    target = str(root)
    auth = ["none"]
    access = "read" if action in READ else "write"
    if action == "init":
        commands = [["init", "--template=", "-b", _ref(branch or "main")]]
    elif action == "status":
        commands = [["status", "--short", "--branch", "--untracked-files=all"]]
    elif action == "diff":
        commands = [["diff", "--no-ext-diff", "--no-textconv", *(["--cached"] if data.get("staged") else []),
                     "--", *(_paths(root, paths) if paths else [])]]
    elif action == "log":
        commands = [["log", "--oneline", "--decorate", "-n", str(min(200, max(1, int(data.get("limit", 30)))))]]
    elif action == "branches":
        commands = [["branch", "-avv"]]
    elif action == "conflicts":
        commands = [["diff", "--name-only", "--diff-filter=U"]]
    elif action == "remotes":
        for name, urls in remotes.items():
            _ref(name)
            for url in urls.values():
                _url(url)
        commands = [["remote", "-v"]]
    elif action in ("stage", "unstage", "resolve"):
        _paths(root, paths)
        if action == "resolve":
            require(data.get("side") in ("ours", "theirs"), "Select ours or theirs")
            commands.append(["checkout", "--" + data["side"], "--", *paths])
        commands.append(["reset" if action == "unstage" else "add", "--", *paths])
    elif action == "commit":
        msg = data.get("message")
        require(isinstance(msg, str) and 0 < len(msg.strip()) < 20000 and "\0" not in msg, "Enter a commit message")
        if data.get("author") or data.get("email"):
            for key in ("author", "email"):
                require(isinstance(data.get(key), str) and data[key].isprintable() and data[key], "Specify author and email")
            extra = {"user.name": data["author"], "user.email": data["email"]}
        commands = [["commit", "--no-gpg-sign", "-m", msg]]
    elif action in BRANCH:
        branch = _ref(branch)
        commands = [{"create_branch": ["branch", branch], "switch": ["switch", "--no-guess", branch],
                     "delete_branch": ["branch", "-d", branch], "merge": ["merge", "--no-edit", branch],
                     "rename_branch": ["branch", "-m", branch]}[action]]
        if action == "rename_branch":
            commands[0].append(_ref(data.get("new_branch")))
    elif action == "abort_merge":
        commands = [["merge", "--abort"]]
    elif action == "add_remote":
        remote = _ref(data.get("remote", "origin"))
        commands = [["remote", "add", remote, _url(data.get("url"))]]
    elif action in SYNC:
        remote = _ref(data.get("remote", "origin"))
        urls = remotes.get(remote, {})
        url = (urls.get("pushurl") if action == "push" else None) or urls.get("url")
        target, auth = sync_target(root, action, url, branch)
        access = action
        # Use the reviewed URL, never a second remote inferred from config.
        if action == "push":
            commands = [["push", "--no-follow-tags", "--porcelain", url, "HEAD:refs/heads/" + branch]]
        else:
            ref = [f"refs/heads/{branch}:refs/remotes/{remote}/{branch}"] if branch else [f"refs/heads/*:refs/remotes/{remote}/*"]
            commands = [["fetch", "--no-recurse-submodules", url, *ref]]
            if action == "pull":
                commands.append(["merge", "--no-edit", f"refs/remotes/{remote}/{branch}"])
    else:
        raise AtlasError("Unsupported Git operation")
    identity = repo_identity(root)
    preview = {"commands": [shlex.join(["git", *a]) for a in commands], **extra}
    if git.is_dir() and action not in READ:
        require((git / "HEAD").is_file() and (git / "HEAD").stat().st_size < 4096, "Invalid repository HEAD")
        head = (git / "HEAD").read_text().strip()
        preview["HEAD"] = head
        if head.startswith("ref: refs/heads/"):
            ref = git / head[5:]
            if ref.resolve().is_relative_to(git) and ref.is_file() and ref.stat().st_size < 90:
                preview["revision"] = ref.read_text().strip()
        if action == "commit" and (git / "index").is_file():
            preview["index"] = sha((git / "index").read_bytes())
    return {"root": root, "identity": identity, "exe": exe, "commands": commands, "extra": extra,
            "network": url if action in SYNC else "", "local_identity": local_identity,
            "request": {"kind": "git", "action": action, "target": target, "access": access,
                        "auth": auth, "preview": preview, "onceOnly": action in ("init", "abort_merge", "delete_branch", "add_remote")}}


def _network(url, auth, env, scratch):
    from .connectors import public_target
    if not url:
        return
    if url.startswith("https://"):
        target, _, _ = public_target(url, web=True)
        loc = urlsplit(url)
        ip = f"[{target.host}]" if ":" in target.host else target.host
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="http.curloptResolve",
                   GIT_CONFIG_VALUE_0=f"{loc.hostname}:{loc.port or 443}:{ip}")
        if auth["auth"] == "git-token":
            token = base64.b64encode((auth.get("username", "oauth2") + ":" + auth["secret"]).encode()).decode()
            env.update(GIT_CONFIG_COUNT="2", GIT_CONFIG_KEY_1="http.extraHeader",
                       GIT_CONFIG_VALUE_1="Authorization: Basic " + token)
    else:
        loc = urlsplit(url if url.startswith("ssh://") else "ssh://" + url.replace(":", "/", 1))
        target, _, _ = public_target("https://" + loc.hostname, web=True)
        known = Path.home() / ".ssh/known_hosts"
        require(known.is_file() and os.environ.get("SSH_AUTH_SOCK"), "SSH requires an active agent and a verified host")
        shutil.copyfile(known, scratch / "known_hosts")
        ssh = ["ssh", "-F", "/dev/null", "-oBatchMode=yes", "-oForwardAgent=no", "-oStrictHostKeyChecking=yes",
               "-oUserKnownHostsFile=" + str(scratch / "known_hosts"), "-oHostKeyAlias=" + loc.hostname,
               "-oHostName=" + target.host]
        env.update(GIT_ALLOW_PROTOCOL="ssh", GIT_SSH_COMMAND=shlex.join(ssh), SSH_AUTH_SOCK=os.environ["SSH_AUTH_SOCK"])


def execute(plan, auth, monitor):
    root, req = plan["root"], plan["request"]
    tmp = data_path("runtime/command-temp")
    tmp.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=tmp) as scratch:
        env = dict(BASE, HOME=scratch, TMPDIR=scratch, GIT_CEILING_DIRECTORIES=str(root.parent))
        _network(plan["network"], auth, env, Path(scratch))
        config = _author_config(plan)
        lines = []
        for command in plan["commands"]:
            monitor()
            args = [plan["exe"], *OPTIONS]
            for k, v in config.items():
                args.extend(["-c", k + "=" + v])
            args += command
            if sys.platform == "darwin":
                from .documents import tex_command
                args = tex_command(args, root, [Path(scratch)], isolate_processes=True,
                                   excluded_dirs=[root / ".atlas", root / ".atlas-trash"],
                                   internet=bool(plan["network"]))
                if req["access"] == "read":
                    args[2] += "(deny file-write* (subpath " + json.dumps(str(root)) + "))"
                if "SSH_AUTH_SOCK" in env:
                    args[2] += "(allow network-outbound (literal " + json.dumps(env["SSH_AUTH_SOCK"]) + "))"
            with tempfile.TemporaryFile(dir=scratch) as output:
                proc = subprocess.Popen(args, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=output,
                                        stderr=subprocess.STDOUT, start_new_session=True)
                try:
                    while proc.poll() is None:
                        monitor()
                        try:
                            proc.wait(.2)
                        except subprocess.TimeoutExpired:
                            pass
                finally:
                    if proc.poll() is None:
                        try:
                            os.killpg(proc.pid, signal.SIGTERM)
                            proc.wait(2)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                        except ProcessLookupError:
                            pass
                        proc.wait()
                output.seek(0)
                lines.append(output.read(50000).decode("utf-8", "replace"))
                if proc.returncode:
                    break
    text = "\n".join(lines)
    if auth.get("secret"):
        text = text.replace(auth["secret"], "[redacted]").replace(env["GIT_CONFIG_VALUE_1"].split()[-1], "[redacted]")
    return {"status": "error" if proc.returncode else "ok", "exit_code": proc.returncode,
            "output": text[:48000], "truncated": len(text) > 48000}
