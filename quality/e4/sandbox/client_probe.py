"""Inert guest HTTP checks through the fixed recipe bridge."""
import json
import pathlib
import sys
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/e4")
from agent import drop_agent

drop_agent()


def call(path, method, body):
    request = urllib.request.Request("http://127.0.0.1:18080" + path,
        data=json.dumps(body).encode() if body is not None else None,
        method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status, response.read(32769)
    except urllib.error.HTTPError as response:
        return response.code, response.read(32769)


body = {"model": "deepseek-v4.1-flash", "messages": [{"role": "user", "content": "PUBLIC_INERT_RECIPE"}], "max_tokens": 16, "stream": False}
status, payload = call("/v1/chat/completions", "POST", body)
result = {"accepted": status == 200 and b"PUBLIC_RECIPE_RESPONSE" in payload,
    "otherRouteRefused": call("/not-authorized", "POST", body)[0] == 404,
    "getRefused": call("/v1/chat/completions", "GET", None)[0] == 405}
body["model"] = "UNAUTHORIZED_RECIPE_MODEL"
result["otherModelRefused"] = call("/v1/chat/completions", "POST", body)[0] == 422
result["onlyLoopback"] = sorted(x.name for x in pathlib.Path("/sys/class/net").iterdir()) == ["lo"]
if sys.argv[1] == "0":
    pathlib.Path("/state/home/only-a").write_text("PUBLIC_SPACE_A")
    result["ownMarkerPresent"] = pathlib.Path("/state/home/only-a").is_file()
else:
    result["spaceAMarkerInvisible"] = not pathlib.Path("/state/home/only-a").exists()
print(json.dumps(result))
