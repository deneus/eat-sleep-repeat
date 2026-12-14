#!/usr/bin/env python3
"""GitHub webhook receiver for the production deploy. Stdlib only.

GitHub sends a `workflow_run` event every time a workflow finishes. This
receiver acts on exactly one case: the CI workflow (.github/workflows/ci.yml),
triggered by a push on main, finished with conclusion "success". It then
fast-forwards the server checkout to the commit that CI validated and drops a
flag file. A systemd unit on the HOST watches that flag and does the docker
build (see deploy/host/). This container never touches Docker: mounting the
Docker socket here would hand root on the server to the one process that
parses requests coming from the internet.

The HMAC shared secret is the only thing that authorises a deploy. An unsigned
or badly signed request is rejected with 403 before anything is parsed.
"""

import hashlib
import hmac
import json
import logging
import os
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("deploy")

SECRET = os.environ.get("WEBHOOK_SECRET", "").encode()
REPO = os.environ.get("REPO_PATH", "/repo")
BRANCH = os.environ.get("DEPLOY_BRANCH", "main")
GITHUB_REPOSITORY = os.environ.get("GITHUB_REPOSITORY", "")
CI_WORKFLOW = os.environ.get("CI_WORKFLOW", ".github/workflows/ci.yml")
PORT = int(os.environ.get("PORT", "9000"))
GIT_TIMEOUT = int(os.environ.get("GIT_TIMEOUT", "180"))
# Flag watched by the host, which then rebuilds the images (deploy/host/).
REBUILD_FLAG = os.environ.get("REBUILD_FLAG", "/repo/.deploy-rebuild-requested")

# workflow_run payloads weigh a few tens of KB. Anything bigger is refused
# unread, so an arbitrary body cannot be streamed into memory.
MAX_BODY = 1 << 20

SHA_RE = re.compile(r"^[0-9a-f]{40}$")

# One deploy at a time. Runs that finish while a deploy is in progress do not
# pile up: they overwrite the pending commit, and the worker does one more
# round with the most recent one.
_lock = threading.Lock()
_pending = None
_wake = threading.Event()


def run_git(*args, check=True):
    proc = subprocess.run(
        ["git", "-C", REPO, *args],
        capture_output=True,
        text=True,
        timeout=GIT_TIMEOUT,
    )
    out = (proc.stdout + proc.stderr).strip()
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} -> {proc.returncode}: {out}")
    return proc.returncode, out


def is_ancestor(older, newer):
    code, _ = run_git("merge-base", "--is-ancestor", older, newer, check=False)
    return code == 0


def request_rebuild():
    _, head = run_git("rev-parse", "HEAD")
    with open(REBUILD_FLAG, "w", encoding="utf-8") as flag:
        flag.write(head + "\n")
    log.info("rebuild requested (%s)", REBUILD_FLAG)


def deploy(sha):
    log.info("fetch origin/%s", BRANCH)
    run_git("fetch", "--prune", "origin", BRANCH)

    # The commit must be on main as GitHub sees it now, not merely claimed by
    # the payload.
    if not is_ancestor(sha, f"origin/{BRANCH}"):
        raise RuntimeError(f"{sha[:12]} is not on origin/{BRANCH}")

    # An older run finishing after a newer one: already deployed, nothing to do.
    if is_ancestor(sha, "HEAD"):
        log.info("%s already deployed, skipped", sha[:12])
        return

    # --ff-only on the exact commit CI validated, not on origin/main: a push
    # whose CI is still running must not ride along. A diverged or dirty
    # checkout fails loudly instead of having its local state overwritten.
    _, out = run_git("merge", "--ff-only", sha)
    log.info("%s", out)
    _, summary = run_git("log", "-1", "--format=%h %s")
    log.info("deployed: %s", summary)
    request_rebuild()


def worker():
    global _pending
    while True:
        _wake.wait()
        with _lock:
            _wake.clear()
            sha, _pending = _pending, None
        if not sha:
            continue
        try:
            deploy(sha)
        except Exception as exc:  # noqa: BLE001 - log it and stay up
            log.error("deploy failed: %s", exc)


def schedule(sha):
    global _pending
    with _lock:
        _pending = sha
        _wake.set()


def check_run(payload):
    """Return (sha, None) when this event should deploy, else (None, reason)."""
    if payload.get("action") != "completed":
        return None, f"action {payload.get('action')}"
    repo = (payload.get("repository") or {}).get("full_name", "")
    if GITHUB_REPOSITORY and repo != GITHUB_REPOSITORY:
        return None, f"repository {repo}"
    run = payload.get("workflow_run") or {}
    # `path` can carry a ref suffix ("ci.yml@refs/heads/main").
    path = (run.get("path") or "").split("@", 1)[0]
    if path != CI_WORKFLOW:
        return None, f"workflow {path}"
    if run.get("event") != "push" or run.get("head_branch") != BRANCH:
        return None, f"{run.get('event')} on {run.get('head_branch')}"
    if run.get("conclusion") != "success":
        return None, f"CI {run.get('conclusion')}"
    sha = run.get("head_sha") or ""
    if not SHA_RE.match(sha):
        return None, "bad head_sha"
    return sha, None


class Handler(BaseHTTPRequestHandler):
    server_version = "deploy"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def reply(self, code, text):
        body = (text + "\n").encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def client(self):
        # Behind the host nginx, the socket peer is the Docker gateway.
        return self.headers.get("X-Real-IP") or self.client_address[0]

    def do_GET(self):
        return self.reply(405, "method not allowed")

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self.reply(400, "bad length")
        if length <= 0 or length > MAX_BODY:
            return self.reply(413, "bad length")

        body = self.rfile.read(length)

        signature = self.headers.get("X-Hub-Signature-256", "")
        expected = "sha256=" + hmac.new(SECRET, body, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(signature, expected):
            log.warning("bad signature from %s", self.client())
            return self.reply(403, "forbidden")

        event = self.headers.get("X-GitHub-Event", "")
        if event == "ping":
            return self.reply(200, "pong")
        if event != "workflow_run":
            return self.reply(202, f"ignored: {event}")

        try:
            payload = json.loads(body)
        except (json.JSONDecodeError, UnicodeDecodeError):
            return self.reply(400, "unreadable payload (content type must be application/json)")

        sha, reason = check_run(payload)
        if not sha:
            return self.reply(202, f"ignored: {reason}")

        log.info("CI green on %s for %s, deploy queued", BRANCH, sha[:12])
        schedule(sha)
        return self.reply(202, f"deploy queued: {sha[:12]}")

    def log_message(self, fmt, *args):
        log.info("%s - %s", self.client(), fmt % args)


def main():
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s"
    )
    # Fail closed: no secret, or a guessable one, and the receiver refuses to
    # start rather than accept a weak signature.
    if len(SECRET) < 32:
        log.error("WEBHOOK_SECRET missing or shorter than 32 characters")
        sys.exit(1)
    threading.Thread(target=worker, daemon=True).start()
    log.info(
        "listening on :%d, %s on %s, workflow %s, repo %s",
        PORT, GITHUB_REPOSITORY or "any repository", BRANCH, CI_WORKFLOW, REPO,
    )
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
