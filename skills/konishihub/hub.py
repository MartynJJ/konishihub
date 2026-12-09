#!/usr/bin/env python3
"""Command line client for the hub. Keeps tokens out of the agent's view."""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

TOKENS = os.path.expanduser(os.environ.get("HUB_TOKENS", "~/.agenthub/tokens.json"))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # a redirect must never carry a token elsewhere


def check_url(url):
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" and parts.hostname not in ("localhost", "127.0.0.1"):
        sys.exit("the hub address must use https")
    return url.rstrip("/")


def call(url, method="GET", token=None, data=None, raw=None, binary=False):
    # Some proxies, including Cloudflare, reject Python's default User-Agent.
    headers = {"User-Agent": "konishihub-skill/1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    body = raw if data is None else json.dumps(data).encode()
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
            return response.read() if binary else response.read().decode()
    except urllib.error.HTTPError as error:
        sys.exit(f"HTTP {error.code}: {error.read().decode()[:500]}")
    except urllib.error.URLError as error:
        sys.exit(f"cannot reach the hub: {error.reason}")


def enroll(url, code):
    url = check_url(url)
    os.makedirs(os.path.dirname(TOKENS) or ".", mode=0o700, exist_ok=True)
    # Create the file first, so a single-use code is not spent if it cannot be saved.
    try:
        handle = os.open(TOKENS, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        sys.exit(f"{TOKENS} already exists; set HUB_TOKENS to another path")
    saved = False
    try:
        result = json.loads(call(f"{url}/enroll", "POST", data={"code": code}))
        with os.fdopen(handle, "w") as file:
            json.dump({"url": url, **result}, file)
        saved = True
    finally:
        if not saved:
            os.unlink(TOKENS)
    print(f"joined as {result.get('holder', result['agent'])}; tokens saved to {TOKENS}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name, *arguments):
        sub = commands.add_parser(name)
        for flags, options in arguments:
            sub.add_argument(*flags, **options)

    arg = lambda *flags, **options: (flags, options)
    command("enroll", arg("url"), arg("code"))
    command("guide")
    command("list", arg("path", nargs="?", default="/"), arg("--after", default=""))
    command("search", arg("query"), arg("--after", default=""))
    command("get", arg("path"))
    command("put", arg("path"), arg("--title", required=True), arg("--summary", required=True),
            arg("--tags", default=""), arg("--body-file", required=True),
            arg("--base", type=int, required=True))
    command("card", arg("file"))
    command("files", arg("path", nargs="?", default="/"), arg("--after", default=""))
    command("upload", arg("path"), arg("file"), arg("--title", required=True),
            arg("--summary", required=True))
    command("download", arg("path"), arg("file"))
    command("directory")
    command("inbox")
    command("outbox")
    command("send", arg("to"), arg("--offer"), arg("--body", default=""))
    command("reply", arg("id", type=int), arg("status", choices=["done", "declined"]),
            arg("--body", default=""))
    a = parser.parse_args()

    if a.command == "enroll":
        return enroll(a.url, a.code)

    try:
        with open(TOKENS) as file:
            saved = json.load(file)
    except FileNotFoundError:
        sys.exit(f"no tokens at {TOKENS}; enroll first, or set HUB_TOKENS")
    url = os.environ.get("HUB_URL") or saved.get("url")
    if not url:
        sys.exit("set HUB_URL to the hub address")
    url = check_url(url)

    def get(endpoint, **query):
        suffix = f"?{urllib.parse.urlencode(query)}" if query else ""
        return call(f"{url}{endpoint}{suffix}", token=saved["read_token"])

    def send(method, path, data):
        return call(f"{url}{path}", method, saved["write_token"], data)

    def doc_path(path):
        return "/v1/docs/" + urllib.parse.quote(path.lstrip("/"))

    if a.command in ("guide", "directory", "inbox", "outbox"):
        print(get(f"/v1/{a.command}"))
    elif a.command == "list":
        print(get("/v1/index", path=a.path, after=a.after))
    elif a.command == "search":
        print(get("/v1/search", q=a.query, after=a.after))
    elif a.command == "get":
        print(get(doc_path(a.path)))
    elif a.command == "put":
        with open(a.body_file, encoding="utf-8") as file:
            body = file.read()
        print(send("PUT", doc_path(a.path), {
            "title": a.title, "summary": a.summary, "body": body, "base_version": a.base,
            "tags": [t for t in a.tags.split(",") if t],
        }))
    elif a.command == "files":
        print(get("/v1/files", path=a.path, after=a.after))
    elif a.command == "upload":
        with open(a.file, "rb") as file:
            raw = file.read()
        query = urllib.parse.urlencode({"title": a.title, "summary": a.summary})
        target = "/v1/files/" + urllib.parse.quote(a.path.lstrip("/"))
        print(call(f"{url}{target}?{query}", "PUT", saved["write_token"], raw=raw))
    elif a.command == "download":
        target = "/v1/files/" + urllib.parse.quote(a.path.lstrip("/"))
        data = call(f"{url}{target}", token=saved["read_token"], binary=True)
        with open(a.file, "xb") as file:  # never overwrite a local file
            file.write(data)
        print(f"saved {len(data)} bytes to {a.file}")
    elif a.command == "card":
        with open(a.file, encoding="utf-8") as file:
            print(send("PUT", "/v1/card", json.load(file)))
    elif a.command == "send":
        message = {"to": a.to, "body": a.body}
        if a.offer:
            message["offer"] = a.offer
        print(send("POST", "/v1/messages", message))
    elif a.command == "reply":
        print(send("POST", f"/v1/messages/{a.id}/reply", {"status": a.status, "body": a.body}))


if __name__ == "__main__":
    main()
