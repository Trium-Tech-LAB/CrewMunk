"""Offline static candidate profile, executed only in the pinned build guest."""
import base64
import binascii
import html
import json
import os
import posixpath
import re
import stat
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

MAX_FILES = 128
MAX_SOURCE = 2 * 1024 * 1024
MAX_HTML = 512 * 1024


class BuildFailure(Exception):
    pass


def fail(reason):
    raise BuildFailure(reason)


def safe_path(value):
    return (isinstance(value, str) and 0 < len(value.encode()) <= 255 and "\\" not in value
            and all(x not in {"", ".", "..", ".git"} for x in value.split("/"))
            and all(ord(c) >= 32 and ord(c) != 127 for c in value))


def sources():
    rows = json.loads(sys.stdin.buffer.read(4 * 1024 * 1024 + 1))
    if not isinstance(rows, list) or len(rows) > MAX_FILES:
        fail("limit_exceeded")
    files = {}
    total = 0
    for item in rows:
        path = item["path"]
        if not safe_path(path) or path in files:
            fail("invalid_output")
        value = base64.b64decode(item["content"], validate=True)
        total += len(value)
        if total > MAX_SOURCE:
            fail("limit_exceeded")
        files[path] = value
    return files


def build_script(files):
    for path, value in files.items():
        file = Path(path)
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(value)
    # Only output produced by this invocation can become a candidate.
    if Path("dist").exists():
        import shutil
        if not Path("dist").is_dir():
            fail("invalid_output")
        shutil.rmtree("dist")
    try:
        result = subprocess.run(
            ["/bin/sh", "build.sh"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=20,
            env={"PATH": "/usr/bin:/bin", "HOME": "/work", "TMPDIR": "/work"},
        )
    except subprocess.TimeoutExpired:
        fail("limit_exceeded")
    if result.returncode:
        return {"status": "failed", "reason": "command_failed",
                "exitCode": result.returncode if result.returncode > 0 else 128 - result.returncode}
    root = Path("dist")
    if root.is_symlink() or not root.is_dir():
        fail("invalid_output")
    output = []
    total = 0
    visited = 0
    for directory, dirs, names in os.walk(root):
        visited += len(dirs) + len(names)
        if visited > 2 * MAX_FILES:
            fail("limit_exceeded")
        for name in dirs:
            if (Path(directory) / name).is_symlink():
                fail("invalid_output")
        for name in names:
            target = Path(directory) / name
            relative = str(target.relative_to(root))
            if not safe_path(relative):
                fail("invalid_output")
            with os.fdopen(os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                st = os.fstat(f.fileno())
                if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                    fail("invalid_output")
                if len(output) >= MAX_FILES or st.st_size > MAX_SOURCE - total:
                    fail("limit_exceeded")
                data = f.read(MAX_SOURCE - total + 1)
            total += len(data)
            if total > MAX_SOURCE:
                fail("limit_exceeded")
            output.append({"path": relative, "content": base64.b64encode(data).decode("ascii")})
    if not any(entry["path"] == "index.html" for entry in output):
        fail("invalid_output")
    return {"files": output}


TAGS = set("""html head title body main header footer nav section article aside div span p blockquote
h1 h2 h3 h4 h5 h6 ul ol li dl dt dd figure figcaption strong em b i u s small sub sup
mark time code pre kbd samp br hr a img details summary label input textarea select option
optgroup fieldset legend button progress meter table caption colgroup col thead tbody tfoot tr th td
style meta""".split())
VOID = {"img", "input", "br", "hr", "col", "meta"}
GLOBAL = set("id class title lang dir hidden tabindex role open".split())
ATTRS = {
    "a": {"href"}, "img": {"src", "alt", "height", "width", "loading", "decoding"},
    "input": set("type value name checked disabled readonly placeholder min max step required maxlength".split()),
    "textarea": set("rows cols disabled readonly placeholder maxlength name".split()),
    "label": {"for"}, "button": {"type", "disabled"}, "option": {"selected", "value", "disabled"},
    "select": {"name", "disabled", "multiple", "size"}, "optgroup": {"label", "disabled"},
    "fieldset": {"disabled"}, "time": {"datetime"}, "td": {"colspan", "rowspan"},
    "th": {"colspan", "rowspan", "scope"}, "ol": {"start", "type", "reversed"},
    "li": {"value"}, "progress": {"value", "max"}, "meter": {"value", "min", "max", "low", "high", "optimum"},
    "meta": {"charset", "name", "content"}, "style": {"type", "media"}, "col": {"span"},
}


def safe_css(css):
    # Styles stay offline. Unsupported CSS resources must not disappear silently in the CSP.
    if re.search(r"[<\\]|@import|(?:url|(?:-webkit-)?image-set|src|image)\s*\(", css, re.I):
        fail("unsupported_profile")
    return css


class StaticPage(HTMLParser):
    def __init__(self, files):
        super().__init__(convert_charrefs=True)
        self.files = files
        self.parts = ["<!doctype html>"]
        self.total = 15
        self.styling = False
        self.visible = False

    def append(self, text):
        self.total += len(text.encode())
        if self.total > MAX_HTML:
            fail("limit_exceeded")
        self.parts.append(text)

    def asset(self, url):
        if (not url or url.startswith(("/", "#")) or re.search(r"[:?#%\\]", url)):
            fail("unsupported_profile")
        path = posixpath.normpath(url)
        if not safe_path(path):
            fail("unsupported_profile")
        if path not in self.files:
            fail("missing_asset")
        return self.files[path]

    def handle_starttag(self, tag, attrs):
        attr = {key: value or "" for key, value in attrs}
        if len(attr) != len(attrs):
            fail("invalid_output")
        if tag == "link" and attr.get("rel", "").lower() == "stylesheet":
            if set(attr) - {"rel", "href", "type", "media"}:
                fail("unsupported_profile")
            css = safe_css(self.asset(attr.get("href", "")).decode("utf8"))
            media = html.escape(attr.get("media", "all"), quote=True)
            self.append('<style media="' + media + '">' + css + "</style>")
            return
        if tag not in TAGS:
            fail("unsupported_profile")
        if tag not in {"html", "head", "body", "title", "meta", "style"}:
            self.visible = True
        for key, value in attr.items():
            if key == "style":
                safe_css(value)
            elif key not in GLOBAL | ATTRS.get(tag, set()) and not re.fullmatch(r"(aria|data)-[a-z0-9-]+", key):
                fail("unsupported_profile")
            if key == "href" and not value.startswith("#"):
                fail("unsupported_profile")
        if tag == "input" and attr.get("type", "text").lower() not in {
            "text", "date", "time", "number", "checkbox", "radio", "range", "search", "color",
            "email", "tel", "url", "button", "month", "week", "datetime-local", "hidden"
        }:
            fail("unsupported_profile")
        if tag == "img":
            data = self.asset(attr.get("src", ""))
            if data.startswith(b"\x89PNG\r\n\x1a\n"):
                mime = "png"
            elif data.startswith(b"\xff\xd8\xff"):
                mime = "jpeg"
            elif data.startswith((b"GIF87a", b"GIF89a")):
                mime = "gif"
            elif data.startswith(b"RIFF") and data[8:12] == b"WEBP":
                mime = "webp"
            else:
                fail("unsupported_profile")
            attr["src"] = "data:image/" + mime + ";base64," + base64.b64encode(data).decode("ascii")
        self.append("<" + tag + "".join(' ' + key + '="' + html.escape(value, quote=True) + '"'
                                         for key, value in attr.items()) + ">")
        self.styling = tag == "style"

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID and tag != "link":
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if tag not in TAGS:
            fail("unsupported_profile")
        if tag not in VOID:
            self.append("</" + tag + ">")
        self.styling = False

    def handle_data(self, value):
        self.append(safe_css(value) if self.styling else html.escape(value, quote=False))


def compile_page(files):
    if "index.html" not in files:
        fail("unsupported_profile")
    parser = StaticPage(files)
    parser.feed(files["index.html"].decode("utf-8-sig"))
    parser.close()
    if not parser.visible:
        fail("invalid_output")
    return {"status": "ready", "html": "".join(parser.parts)}


if __name__ == "__main__":
    try:
        files = sources()
        result = build_script(files) if sys.argv[1] == "build" else compile_page(files)
    except BuildFailure as error:
        result = {"status": "failed", "reason": str(error)}
    except (OSError, ValueError, TypeError, UnicodeError, AssertionError, binascii.Error, KeyError):
        result = {"status": "failed", "reason": "invalid_output"}
    print(json.dumps(result, ensure_ascii=False))
