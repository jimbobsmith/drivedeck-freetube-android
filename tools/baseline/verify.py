"""Check the two debug APKs offline using the Android SDK and Python 3.10+."""
import argparse
import hashlib
import json
import os
import re
import subprocess
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZipFile


def require(condition, message):
    if not condition:
        raise ValueError(message)


class WebFiles(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = set()

    def handle_starttag(self, tag, attrs):
        data = dict(attrs)
        if tag == "script" or (tag == "link" and data.get("rel") == "stylesheet"):
            path = data.get("src" if tag == "script" else "href")
            if path:
                url = urlsplit(path)
                require(not url.scheme and not url.netloc, "Unexpected external entry script or style")
                self.paths.add("assets/" + url.path.removeprefix("./"))


def run(tool, *args):
    return subprocess.run([str(tool), *args], check=True, capture_output=True,
                          encoding="utf-8", errors="replace").stdout


def field(pattern, text):
    match = re.search(pattern, text, re.MULTILINE)
    require(match, "Missing APK field " + pattern)
    return match.group(1)


def inspect(path, tools, package, label):
    sig = run(tools / ("apksigner.bat" if os.name == "nt" else "apksigner"),
              "verify", "--verbose", "--print-certs", str(path))
    signer = field(r"^Signer #1 certificate SHA-256 digest: ([a-f0-9]{64})", sig)
    badging = run(tools / ("aapt.exe" if os.name == "nt" else "aapt"), "dump", "badging", str(path))
    require(field(r"^package: name='([^']+)'", badging) == package, "Unexpected package")
    require(field(r"^application-label:'([^']+)'", badging) == label, "Unexpected label")
    require(field(r"^launchable-activity: name='([^']+)'", badging)
            == "io.freetubeapp.freetube.MainActivity", "Missing launcher")
    require("application-debuggable" in badging, "Expected a debug build")
    require(field(r"^sdkVersion:'(\d+)'", badging) == "29", "Check the minimum SDK")
    require(field(r"^targetSdkVersion:'(\d+)'", badging) == "34", "Check the target SDK")
    version = field(r"^package: .*versionName='([^']+)'", badging)
    code = field(r"^package: .*versionCode='(\d+)'", badging)
    require((version, code) == ("0.26.0", "260000000"), "Check version")
    permissions = sorted(re.findall(r"^uses-permission[^:]*: name='([^']+)'", badging, re.MULTILINE))
    require(permissions == sorted([
        "android.permission.ACCESS_NETWORK_STATE",
        "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
        "android.permission.INTERNET",
        "android.permission.POST_NOTIFICATIONS",
        package + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
    ]), "Review changed permissions")
    with ZipFile(path) as apk:
        require(apk.testzip() is None, "Damaged archive")
        files = set(apk.namelist())
        require(len(files) == len(apk.infolist()), "Duplicate archive entries")
        require("classes.dex" in files, "Missing Android code")
        parser = WebFiles()
        parser.feed(apk.read("assets/index.html").decode("utf-8"))
        require("assets/web.js" in parser.paths, "Missing WebView entrypoint")
        for name in parser.paths | {"assets/decipher.html", "assets/botGuardScript.js"}:
            require(name in files and apk.getinfo(name).file_size, "Missing or empty " + name)
        payload = {name: hashlib.sha256(apk.read(name)).hexdigest() for name in files
                   if not name.startswith("META-INF/") and not name.endswith("/")
                   and name not in {"AndroidManifest.xml", "resources.arsc"}}
    return dict(file=path.name, package=package, label=label, version=version, code=int(code),
                signer=signer, permissions=permissions, assets=sum(name.startswith('assets/') for name in payload),
                sha256=hashlib.sha256(path.read_bytes()).hexdigest(), bytes=path.stat().st_size), payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build_tools", type=Path)
    parser.add_argument("upstream", type=Path)
    parser.add_argument("comparison", type=Path)
    args = parser.parse_args()
    first, a = inspect(args.upstream, args.build_tools, "io.freetubeapp.freetube", "FreeTube Android")
    test, b = inspect(args.comparison, args.build_tools, "com.drivedeck.freetube.test", "DD FreeTube Test")
    require(first["signer"] == test["signer"], "Expected the same local debug certificate")
    require(a == b, "Code or assets differ outside the permitted packaging changes")
    print(json.dumps([first, test], indent=2))


if __name__ == "__main__":
    main()
