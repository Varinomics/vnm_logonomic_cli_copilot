"""Copilot native API fixture peer for the separate actual Logonomic host gate.

This is test-only native API simulation. The installed provider package and its
prepared managed extension execute unchanged; stock-runtime proof is separate.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import time


support = Path(sys.argv[sys.argv.index("--support-directory") + 1]).resolve(strict=True)
sys.path.insert(0, str(support))
from provider_chat_peer import assistant_text, parse_arguments, read_records, run_peer


LAUNCHER = r"""
#define _POSIX_C_SOURCE 200809L
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    for (int index = 1; index < argc; ++index) {
        if (strcmp(argv[index], "--version") == 0) {
            puts("GitHub Copilot CLI 1.0.124.");
            puts("Native API fixture for actual-host validation; not an installed Copilot runtime.");
            return 0;
        }
        if (strcmp(argv[index], "--help") == 0) {
            puts("Copilot native API fixture\n  --no-auto-update\n  --experimental\n  --plugin-dir <path>");
            return 0;
        }
    }
    char root[PATH_MAX];
    const ssize_t count = readlink("/proc/self/exe", root, sizeof(root) - 1);
    if (count < 1 || (size_t)count >= sizeof(root) - 1) { return 111; }
    root[count] = '\0';
    char *separator = strrchr(root, '/');
    if (!separator) { return 111; }
    *separator = '\0';
    separator = strrchr(root, '/');
    if (!separator) { return 111; }
    *separator = '\0';
    char script[PATH_MAX];
    const int length = snprintf(script, sizeof(script), "%s/copilot_chat_host_runtime.mjs", root);
    if (length < 0 || (size_t)length >= sizeof(script)) { return 111; }
    char **args = calloc((size_t)argc + 2, sizeof(char *));
    if (!args) { return 111; }
    args[0] = "node";
    args[1] = script;
    for (int index = 1; index < argc; ++index) { args[index + 1] = argv[index]; }
    execvp(args[0], args);
    perror("Copilot native API fixture node launcher");
    return 111;
}
"""


def main():
    options = parse_arguments("copilot")
    root = options.directory
    manifest = json.loads((options.package_directory / "logonomic-cli-addon.json").read_text())
    if manifest["package_id"] != "logonomic.cli.copilot":
        raise ValueError("Copilot peer requires the real Copilot provider package")
    for name in ("bin", "profile", "workspace"):
        (root / name).mkdir(mode=0o700)
    node = shutil.which("node")
    compiler = shutil.which("cc")
    if not node or not compiler:
        raise RuntimeError("Copilot native API fixture requires existing Node and C compiler")
    source = Path(__file__).resolve().parent / "support"
    for name in ("copilot_chat_host_runtime.mjs", "copilot_chat_host_sdk.mjs", "copilot_chat_host_loader.mjs"):
        shutil.copy2(source / name, root / name)
    launcher_source = root / "native_launcher.c"
    launcher_source.write_text(LAUNCHER)
    launcher = root / "bin/copilot"
    command = [compiler, "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", str(launcher_source), "-o", str(launcher)]
    compiled = subprocess.run(command, check=True, capture_output=True, timeout=30)
    (root / "compiler.json").write_text(json.dumps({"command": command,
        "stdout": compiled.stdout.decode(), "stderr": compiled.stderr.decode(),
        "launcher_sha256": hashlib.sha256(launcher.read_bytes()).hexdigest()}, indent=2) + "\n")
    expected = {"prompt": f"LOGONOMIC_PROVIDER_CHAT_INPUT_{options.fixture_id}",
        "assistant_text": assistant_text(options.fixture_id),
        "terminal_input": f"LOGONOMIC_PROVIDER_CHAT_TERMINAL_{options.fixture_id}",
        "switch_input": "/clear", "selection_after_switch": "retire", "discovery_after_switch": "replacement"}
    extension = options.package_directory / "assets/copilot-chat/com.github.copilot/extensions/logonomic-chat/extension.mjs"
    extension_files = {name: hashlib.sha256((extension.parent / name).read_bytes()).hexdigest()
        for name in ("extension.mjs", "native_chat.mjs", "session_chat_native_endpoint.mjs")}
    configuration = {"fixture_id": options.fixture_id, "root": str(root),
        "extension": str(extension.resolve(strict=True)), "extension_files": extension_files, "expected": expected}
    (root / "configuration.json").write_text(json.dumps(configuration, ensure_ascii=False) + "\n")
    events_path = root / "native-events.jsonl"
    first_id = f"copilot-native-fixture-{options.fixture_id}-1"
    second_id = f"copilot-native-fixture-{options.fixture_id}-2"

    def records():
        values = read_records(events_path)
        if any(item.get("fixture_id") != options.fixture_id for item in values):
            raise AssertionError("Native fixture evidence identity changed")
        if any(item["event"] == "failure" for item in values):
            raise AssertionError("Native fixture recorded a failure")
        return values

    def owned_alive(pid):
        try:
            return str(root).encode() in Path(f"/proc/{pid}/cmdline").read_bytes()
        except (FileNotFoundError, ProcessLookupError):
            return False

    def assert_scenario(request):
        values = records()
        rich = [item for item in values if item["event"] == "rich_input"]
        terminal = [item for item in values if item["event"] == "terminal_input"]
        navigation = [item for item in values if item["event"] == "navigation"]
        completed = [item for item in values if item["event"] == "assistant_completed"]
        starts = [item for item in values if item["event"] == "activation_ready"]
        launches = [item for item in values if item["event"] == "runtime_start"]
        assert len(launches) == 1 and launches[0]["extension_sha256"] == extension_files["extension.mjs"], launches
        assert len(rich) == 1 and rich[0]["session_id"] == first_id and rich[0]["prompt"] == expected["prompt"], rich
        assert rich[0]["mode"] == "enqueue" and not rich[0]["attachments"], rich
        assert len(terminal) == 1 and terminal[0]["session_id"] == first_id and terminal[0]["text"] == expected["terminal_input"], terminal
        assert len(navigation) == 1 and navigation[0]["from"] == first_id and navigation[0]["to"] == second_id, navigation
        assert len(completed) == 1 and completed[0]["sha256"] == hashlib.sha256(expected["assistant_text"].encode()).hexdigest(), completed
        assert [item["session_id"] for item in starts] == [first_id, second_id], starts
        assert request.get("selected_conversation", first_id) == first_id, request
        assert any(item["event"] == "extension_exit" and item["session_id"] == first_id for item in values), values
        return {"proof_kind": "native-api-fixture", "rich_input_count": len(rich),
            "terminal_input_count": len(terminal), "navigation_count": len(navigation),
            "original_conversation": first_id, "destination_conversation": second_id,
            "destination_rich_inputs": 0, "event_count": len(values),
            "loaded_extension": launches[0]["extension"], "installed_extension": str(extension),
            "compiler_evidence": str(root / "compiler.json")}

    def finish(request):
        evidence = assert_scenario(request)
        values = records()
        assert any(item["event"] == "runtime_exit" for item in values), "Original PTY fixture did not shut down"
        pids = {item["pid"] for item in values if item["event"] in ("runtime_start", "extension_start")}
        assert not any(owned_alive(pid) for pid in pids), "Native fixture or extension child remains alive"
        registration = next(item["registration_file"] for item in values if item["event"] == "runtime_start")
        retained = Path(registration).exists()
        if retained:
            descriptor = json.loads(Path(registration).read_text())
            try:
                with socket.create_connection(("127.0.0.1", descriptor["port"]), timeout=.2):
                    raise AssertionError("Native endpoint still accepts connections after shutdown")
            except ConnectionRefusedError:
                pass
        return {**evidence, "native_cleanup_confirmed": True, "registration_retained_after_exit": retained}

    def cleanup():
        if not events_path.exists():
            return
        values = read_records(events_path)
        pids = {item["pid"] for item in values if item.get("event") in ("runtime_start", "extension_start")}
        for pid in pids:
            if owned_alive(pid):
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        until = time.monotonic() + 2
        while any(owned_alive(pid) for pid in pids) and time.monotonic() < until:
            time.sleep(.05)
        for pid in pids:
            if owned_alive(pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    ready = {"launcher": {"script_body": '"' + str(launcher).replace('"', '"""') + '" --experimental',
        "runner_key": "direct", "environment": {"PATH": os.pathsep.join([str(root / "bin"), str(Path(node).parent), "/usr/bin", "/bin"]),
            "COPILOT_HOME": str(root / "profile")}}, "working_directory": str(root / "workspace"), "expected": expected}
    return run_peer("copilot", options, ready, assert_scenario, finish, cleanup)


if __name__ == "__main__":
    raise SystemExit(main())
