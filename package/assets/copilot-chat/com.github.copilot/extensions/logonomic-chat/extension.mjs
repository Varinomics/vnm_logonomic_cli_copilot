import { joinSession } from "@microsoft/copilot-sdk/extension";
import { isAbsolute, join } from "node:path";
import { start_copilot_chat } from "./native_chat.mjs";

const directory = process.env.VNM_COPILOT_CHAT_DIRECTORY;
if (directory && isAbsolute(directory)) {
    // joinSession uses the parent-owned SDK transport and current SESSION_ID.
    // No client/server, conversation, permission policy or model is created.
    const session = await joinSession({
        events: { streaming: true, includeSubAgentStreamingEvents: false },
        // The default join handler opts out of permission event delivery.
        // Explicit no-result enrollment observes requests without deciding them
        // or replacing the terminal's responder; typed RPC receipts settle races.
        permissions: { onRequest: () => ({ kind: "no-result" }) },
    });
    const endpoint = await start_copilot_chat(session, join(directory, "native-chat.json"));
    process.once("SIGTERM", () => { void endpoint.close().finally(() => process.exit(0)); });
    process.once("SIGINT", () => { void endpoint.close().finally(() => process.exit(0)); });
}
