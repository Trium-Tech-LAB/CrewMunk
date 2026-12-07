"""Guest-only smoke test of the pinned OpenCode server. It sends no prompts."""
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import select
import subprocess
from traceback import extract_tb
from contextlib import contextmanager
from pathlib import Path
from time import sleep
from urllib.parse import urlencode, urlsplit

from agent import drop_agent

BINARY = "/usr/local/bin/opencode"
LIMIT = 2 * 1024 * 1024
WORKSPACE_CONFIG = "/state/work/opencode.json"
PROJECT_USERNAME = "crewmunk-e4-config-sentinel"
LOCATION_QUERY = "?" + urlencode({"location[directory]": "/state/work"})
CONFIG_QUERY = "/api/config" + LOCATION_QUERY


@contextmanager
def server(*, allow_project_config=False, profile=None, end_group=None):
    password = secrets.token_hex(32)
    environment = {
        **os.environ,
        "OPENCODE_PASSWORD": password,
        "OPENCODE_DISABLE_MODELS_FETCH": "1",
        "OPENCODE_DISABLE_AUTOUPDATE": "1",
        "OPENCODE_CONFIG_PROJECT_DISABLE": "0" if allow_project_config else "1",
        "OPENCODE_DISABLE_CLAUDE_CODE": "1",
        "OPENCODE_FILEWATCHER_DISABLE": "1",
    }
    if profile is not None:
        environment["OPENCODE_CONFIG_CONTENT"] = profile
    with subprocess.Popen(
        [BINARY, "serve", "--stdio", "--port", "0"], cwd="/state/work", env=environment,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        # With end_group, OpenCode leads its own process group, and what it left there ends with it.
        start_new_session=end_group is not None,
    ) as process:
        try:
            assert select.select([process.stdout], [], [], 20)[0], "server ready timeout"
            url = json.loads(process.stdout.readline(1024))["url"]
            assert re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}/?", url), "unexpected bind"
            authorization = base64.b64encode(f"opencode:{password}".encode()).decode()
            yield urlsplit(url).port, f"Basic {authorization}"
        finally:
            process.stdin.close()
            try:
                assert process.wait(timeout=5) == 0, "stdio shutdown"
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
                raise
            finally:
                if end_group:
                    end_group(process.pid)


@contextmanager
def request(port, authorization, method, path, body=None):
    headers = {}
    if authorization is not None:
        headers["Authorization"] = authorization
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        connection.request(method, path, body=body, headers=headers)
        yield connection.getresponse()
    finally:
        connection.close()


def fetch(server_details, method, path, body=None):
    with request(*server_details, method, path, body) as response:
        assert 200 <= response.status < 300, f"{method} {response.status}"
        raw = response.read(LIMIT + 1)
        assert len(raw) <= LIMIT, "response size"
        return json.loads(raw)


def events(response):
    assert response.status == 200, "event status"
    assert response.headers["Content-Type"].split(";")[0] == "text/event-stream", "event type"
    for _ in range(40):
        line = response.readline(8193)
        if not line:
            return
        assert len(line) <= 8192 and line.endswith(b"\n"), "event size"
        if line.startswith(b"data:"):
            yield json.loads(line[5:])
    raise AssertionError("event limit")


def verify_connected(server_details):
    with request(*server_details, "GET", "/api/event") as response:
        assert next(events(response), {}).get("type") == "server.connected", "connected event"


def log_watermark(server_details, session_id):
    path = f"/api/experimental/session/{session_id}/log?follow=false"
    with request(*server_details, "GET", path) as response:
        records = list(events(response))
    # The pinned CLI does not enable storage of event bodies.
    assert len(records) == 1 and records[0]["type"] == "log.synced", "log marker only"
    watermark = records[0]
    assert watermark["aggregateID"] == session_id and type(watermark["seq"]) is int
    return watermark["seq"]



def project_configuration(server_details):
    entries = fetch(server_details, "GET", CONFIG_QUERY)
    assert isinstance(entries, list)
    return [entry for entry in entries if entry.get("path") == WORKSPACE_CONFIG]


def verify_recipe_profile(profile):
    with server(profile=profile) as setup:
        spec = fetch(setup, "GET", "/openapi.json")
        assert spec["paths"]["/api/model/default"]["get"]["operationId"] == "model.default"
        assert spec["paths"]["/api/provider/{providerID}"]["get"]["operationId"] == "provider.get"
        for _ in range(20):
            value = fetch(setup, "GET", "/api/model/default" + LOCATION_QUERY)
            if value["data"] is not None:
                break
            sleep(0.1)
        model = value["data"]
        assert model is not None and model["providerID"] == "crewmunk-recipe", "default provider"
        assert model["modelID"] == "deepseek-v4.1-flash" and model["enabled"] is True, "default model"
        assert model["compatibility"]["maxTokensField"] == "max_tokens", "model token field"
        assert model["limit"]["output"] == 64 and model["capabilities"]["tools"] is False
        provider = fetch(setup, "GET", "/api/provider/crewmunk-recipe" + LOCATION_QUERY)["data"]
        assert provider["id"] == "crewmunk-recipe", "configured provider"
        assert provider["settings"]["baseURL"] == "http://127.0.0.1:18080/v1", "provider origin"


def main(binary_sha256, recipe_profile):
    drop_agent()
    assert os.getuid() == os.getgid() == 1000
    with Path(BINARY).open("rb") as binary:
        digest = hashlib.file_digest(binary, "sha256").hexdigest()
    assert digest == binary_sha256, "binary SHA-256"
    version = subprocess.check_output([BINARY, "--version"], timeout=10, text=True).strip()
    assert version == "opencode v2.3.0", "binary version"
    fixture = {"username": PROJECT_USERNAME}
    with Path(WORKSPACE_CONFIG).open("x") as config:
        json.dump(fixture, config)
    with server(allow_project_config=True) as enabled:
        spec = fetch(enabled, "GET", "/openapi.json")
        assert spec["paths"]["/api/config"]["get"]["operationId"] == "config.get"
        documents = project_configuration(enabled)
        assert len(documents) == 1 and documents[0]["info"]["username"] == PROJECT_USERNAME
    with server() as first:
        assert not project_configuration(first), "project config was read despite disable flag"
        assert json.loads(Path(WORKSPACE_CONFIG).read_bytes()) == fixture, "project fixture unchanged"
        with request(first[0], None, "GET", "/api/session") as response:
            assert response.status in (401, 403), "unauthenticated request"
        spec = fetch(first, "GET", "/openapi.json")
        operations = {
            ("post", "/api/session"): "session.create",
            ("get", "/api/session/{sessionID}"): "session.get",
            ("patch", "/api/session/{sessionID}"): "session.update",
            ("get", "/api/event"): "event.subscribe",
            ("get", "/api/experimental/session/{sessionID}/log"): "experimental.session.log",
            ("post", "/api/session/{sessionID}/interrupt"): "session.interrupt",
        }
        for (method, path), operation in operations.items():
            assert spec["paths"][path][method]["operationId"] == operation, f"OpenAPI operation {operation}"
        verify_connected(first)
        title = "Crewmunk empty session smoke test"
        session = fetch(first, "POST", "/api/session", {"title": title, "location": {"directory": "/state/work"}})["data"]
        session_id = session["id"]
        assert re.fullmatch(r"[A-Za-z0-9_-]{1,128}", session_id), "session ID format"
        path = f"/api/session/{session_id}"
        assert fetch(first, "GET", path)["data"]["id"] == session_id, "session identity"
        aborted = fetch(first, "POST", path + "/interrupt?resume=false")
        assert aborted == {"interrupted": False}, "idle interrupt"
        initial_sequence = log_watermark(first, session_id)
        title += " updated"
        with request(*first, "PATCH", path, {"title": title}) as response:
            assert response.status == 204, "rename status"
    with server() as second:
        verify_connected(second)
        saved = fetch(second, "GET", path)["data"]
        assert saved["id"] == session_id and saved["title"] == title, "session after restart"
        assert log_watermark(second, session_id) > initial_sequence, "persisted log watermark"
    verify_recipe_profile(recipe_profile)
    print(json.dumps({
        "binarySha256": digest,
        "version": version,
        "uid": os.getuid(),
        "firstOpenApiOperations": list(operations.values()),
        "unauthenticatedDenied": True,
        "sseConnections": 2,
        "idleInterrupt": aborted["interrupted"],
        "sessionFoundAfterProcessRestart": True,
        "sessionRenameFoundAfterProcessRestart": True,
        "logWatermarkAdvancedAcrossProcessRestart": True,
        "logEventBodiesObserved": 0,
        "stdioShutdowns": 4,
        "recipeDefaultModel": {"providerID": "crewmunk-recipe", "id": "deepseek-v4.1-flash"},
        "recipeProviderFound": True,
        "recipeProviderOrigin": "http://127.0.0.1:18080/v1",
        "recipeMaximumOutputTokens": 64,
        "recipeMaxTokensField": "max_tokens",
        "recipeToolsEnabled": False,
        "configApiOperation": "config.get",
        "syntheticProjectDocumentSeenWithDiscoveryEnabled": True,
        "syntheticProjectDocumentAbsentWithDiscoveryDisabled": True,
        "promptRequests": 0,
        "modelCalls": 0,
    }))


if __name__ == "__main__":
    # The expected digest arrives as inert data in the host-supplied script.
    try:
        main(EXPECTED_SHA256, RECIPE_PROFILE)
    except (AssertionError, KeyError, OSError, ValueError, subprocess.SubprocessError) as error:
        detail = str(error) if type(error) is AssertionError else type(error).__name__
        raise SystemExit(f"session smoke test failed: {detail} (line {extract_tb(error.__traceback__)[-1].lineno})")
