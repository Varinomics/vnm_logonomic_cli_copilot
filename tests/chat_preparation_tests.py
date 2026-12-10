"""Packaged adapter launch negotiation; native executable is an explicit fixture."""
import copy
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

from launcher_protocol_tests import Adapter, check, successful
from initial_prompt_tests import request_for


with tempfile.TemporaryDirectory(prefix="copilot-chat-") as temporary:
    root = Path(temporary)
    package = Path(sys.argv[1])
    os.environ["LOGONOMIC_ADDON_PACKAGE_ROOT"] = str(package)
    os.environ["LOGONOMIC_ADDON_SCRATCH_DIR"] = str(root)
    executable = package / "adapter" / ("copilot_adapter.exe" if os.name == "nt" else "copilot_adapter")
    adapter = Adapter(str(executable))
    try:
        native = root / ("copilot.exe" if os.name == "nt" else "copilot")
        shutil.copy2(sys.argv[2], native)
        request = request_for(native, temporary, sys.argv[3])
        request["declared_assets"] = json.loads((package / "capabilities/managed-assets@1.json").read_text())["payload"]["assets"]
        request["session_chat"] = {"version": 2}
        ordinary = successful(adapter.invoke("launch-preparation", 3, "prepare", request))
        check(not ordinary["session_chat"]["available"], "experimental mode is never enabled implicitly")
        check("--experimental" not in ordinary["argv"], "original native option retained")
        request["launcher_argv"].append("--experimental")
        request["launcher"]["script_body"] += " --experimental"
        prepared = successful(adapter.invoke("launch-preparation", 3, "prepare", request))
        check(prepared["session_chat"]["available"], "native fixture accepts original-session plugin preparation")
        check(prepared["argv"][:len(request["launcher_argv"])] == request["launcher_argv"], "model and deny-tool policy survive")
        check(prepared["argv"][-2:] == ["--plugin-dir", str(package / "assets/copilot-chat")], "package generation owns plugin")
        check(prepared["initial_prompt"] == ordinary["initial_prompt"], "chat preserves exact first-message receipt")
        check(prepared["environment"]["set"]["VNM_COPILOT_CHAT_DIRECTORY"] == prepared["session_chat"]["binding"]["directory"], "private native endpoint binding")
        refused = copy.deepcopy(request)
        refused["launcher_argv"].append("--no-experimental")
        refused["launcher"]["script_body"] += " --no-experimental"
        result = successful(adapter.invoke("launch-preparation", 3, "prepare", refused))
        check(not result["session_chat"]["available"], "native explicit disable cannot be overridden")
        refused = copy.deepcopy(request)
        refused["declared_assets"] = []
        result = successful(adapter.invoke("launch-preparation", 3, "prepare", refused))
        check(not result["session_chat"]["available"], "unmanaged helper cannot acquire chat authority")
    finally:
        adapter.close()
print("PASS Copilot packaged chat preparation (native fixture)")
