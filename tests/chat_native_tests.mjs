// Native-protocol fixture using the packaged production extension. The oracle
// is Copilot 1.0.124's shipped SessionEvent/RPC declarations, not a stock run.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const { start_copilot_chat } = await import(pathToFileURL(join(process.argv[2], "assets/copilot-chat/com.github.copilot/extensions/logonomic-chat/native_chat.mjs")));
const nonce = () => randomBytes(16).toString("hex");
const directory = await mkdtemp(join(tmpdir(), "copilot-native-chat-"));
const registration = join(directory, "native-chat.json");
const listeners = new Set();
const calls = [];
let event_id = 0;
let snapshot_calls = 0;
let reject_input = false;
const native_event = (type, data) => ({ id: `native-event-${++event_id}`, timestamp: "2026-12-10T00:00:00Z", parentId: null, type, data });
const emit = (type, data) => { const event = native_event(type, data); for (const listener of [...listeners]) { listener(event); } };
const session = {
    sessionId: "original-native-session",
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async getEvents() {
        ++snapshot_calls;
        return [native_event("user.message", { messageId: "u1", content: "original terminal input" }),
            native_event("assistant.message", { messageId: "a1", content: "```mermaid\nflowchart LR\n A-->B\n```\n" + "x".repeat(20000), turnId: "t1" }),
            native_event("assistant.message", { messageId: "history-part-one", content: "Before reasoning", apiCallId: "history-response", chunkIndex: 0, chunkCount: 2 }),
            native_event("assistant.message", { messageId: "history-part-two", content: "After reasoning", apiCallId: "history-response", chunkIndex: 1, chunkCount: 2 })];
    },
    async send(value) {
        calls.push(["send", value]);
        if (reject_input) { throw new Error("lost native receipt"); }
        return "native-message-receipt";
    },
    rpc: {
        ui: {
            async snapshot() { return { supportsMcpApps: true, pendingUserInputRequests: [], pendingExitPlanModeRequests: [],
                pendingElicitationRequests: [{ requestId: "form", request: { message: "Typed values", mode: "form",
                    requestedSchema: { type: "object", properties: { count: { type: "integer" }, approved: { type: "boolean" } } } } }] }; },
            async handlePendingElicitation(value) { calls.push(["elicitation", value]); emit("elicitation.completed", { requestId: value.requestId }); return { success: true }; },
            async handlePendingUserInput(value) { calls.push(["question", value]); return { success: false }; },
            async handlePendingExitPlanMode(value) { calls.push(["plan", value]); return { success: true }; },
        },
        permissions: {
            async pendingRequests() { return { items: [] }; },
            async handlePendingPermissionRequest(value) { calls.push(["permission", value]); return { success: true }; },
        },
        mcp: { apps: {
            async callTool(value) { calls.push(["app", value]); return { content: [{ type: "text", text: "native result" }], isError: false }; },
            async readResource(value) { calls.push(["app-resource", value]); return { contents: [{ uri: value.uri, text: "native resource" }] }; },
        } },
    },
};
const endpoint = await start_copilot_chat(session, registration);
const descriptor = JSON.parse(await readFile(registration, "utf8"));
const sockets = [];
async function exchange(operation, payload, hold = false)
{
    const socket = createConnection({ host: "127.0.0.1", port: descriptor.port });
    sockets.push(socket);
    const reader = createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
    socket.write(JSON.stringify({ version: 2, ...descriptor, version: 2, operation, provider_session_id: "host-native",
        transition_nonce: "transition", payload }) + "\n");
    const next = async () => {
        const result = await reader.next();
        assert.equal(result.done, false, "native watch ended unexpectedly");
        return JSON.parse(result.value);
    };
    const first = await next();
    if (hold) { return { first, next, socket }; }
    socket.end();
    return first.result;
}
const rows = new Map();
const pending = new Map();
function ingest(frame)
{
    assert(!frame.unavailable, JSON.stringify(frame));
    for (const change of frame.changes) {
        if (change.kind === "upsert") { rows.set(change.record.id, change.record); }
        if (change.kind === "request_upsert") { pending.set(change.request.id, change.request); }
        if (change.kind === "request_remove") { pending.delete(change.id); }
    }
}
try {
    const listed = await exchange("chat-list", { cursor: "", limit: 32 });
    assert.deepEqual(listed.candidates.map(item => item.id), [session.sessionId]);
    const wrong = await exchange("chat-open", { stream_id: nonce(), conversation_id: "saved-unloaded-session" });
    assert.equal(wrong.available, false);
    assert.equal(snapshot_calls, 0, "opening a saved ID must not load it");
    const stream_id = nonce();
    const watch = await exchange("chat-open", { stream_id, conversation_id: session.sessionId }, true);
    assert.equal(watch.first.result.available, true);
    ingest(await watch.next());
    assert(rows.get("assistant:a1").text.endsWith("x".repeat(20000)), "formatted answer is intact");
    assert.equal(rows.get("assistant:history-part-one").state, "completed");
    assert.equal(rows.get("assistant:history-part-two").state, "completed");
    assert.equal(snapshot_calls, 1);
    const original_revision = pending.get("form").revision;
    const operation_id = nonce();
    const response = { stream_id, operation_id, request_id: "form", revision: original_revision, kind: "answer", response: { count: 7, approved: false } };
    const answered = await exchange("chat-respond", response);
    assert.equal(answered.disposition, "accepted");
    assert.deepEqual(calls.at(-1), ["elicitation", { requestId: "form", result: { action: "accept", content: { count: 7, approved: false } } }]);
    assert.deepEqual(await exchange("chat-respond", response), answered);
    assert.equal(calls.filter(item => item[0] === "elicitation").length, 1);
    ingest(await watch.next());
    assert(!pending.has("form"), "native completion withdraws request");
    emit("elicitation.requested", { requestId: "form", message: "Again", requestedSchema: { type: "object" } });
    ingest(await watch.next());
    assert(pending.get("form").revision > original_revision);
    assert.equal((await exchange("chat-respond", { ...response, operation_id: nonce() })).disposition, "rejected");
    emit("permission.requested", { requestId: "approve", permissionRequest: { kind: "shell", fullCommandText: "native command" } });
    ingest(await watch.next());
    assert.equal((await exchange("chat-respond", { stream_id, operation_id: nonce(), request_id: "approve", revision: pending.get("approve").revision,
        kind: "answer", response: { decision: "approve-once" } })).disposition, "accepted");
    assert.deepEqual(calls.at(-1)[1], { requestId: "approve", result: { kind: "approve-once" } });
    ingest(await watch.next());
    const text = "verbatim\n**human text**";
    assert.equal((await exchange("chat-submit", { stream_id, operation_id: nonce(), inputs: [{ kind: "text", text }] })).disposition, "accepted");
    assert.equal(calls.at(-1)[1].prompt, text);
    emit("assistant.turn_start", { turnId: "t2" });
    emit("assistant.message_start", { messageId: "a2" });
    emit("assistant.message_delta", { messageId: "a2", deltaContent: "**stream" });
    emit("assistant.message_delta", { messageId: "a2", deltaContent: "ing**" });
    emit("assistant.message", { messageId: "a2", content: "**streaming**", turnId: "t2" });
    while (rows.get("assistant:a2")?.state !== "completed") { ingest(await watch.next()); }
    assert.equal(rows.get("assistant:a2").text, "**streaming**");
    emit("assistant.message", { messageId: "part-one", content: "First whole message", apiCallId: "one-response", chunkIndex: 0, chunkCount: 2 });
    while (!rows.has("assistant:part-one")) { ingest(await watch.next()); }
    assert.equal(rows.get("assistant:part-one").state, "completed", "each native message is complete before a later reasoning-boundary message arrives");
    emit("assistant.message", { messageId: "part-two", content: "Second whole message", apiCallId: "one-response", chunkIndex: 1, chunkCount: 2 });
    while (!rows.has("assistant:part-two")) { ingest(await watch.next()); }
    assert.equal(rows.get("assistant:part-two").state, "completed");
    assert.equal(rows.get("assistant:part-one").text, "First whole message");
    assert.equal(rows.get("assistant:part-two").text, "Second whole message");
    assert.equal(rows.get("assistant:part-two").data.apiCallId, rows.get("assistant:part-one").data.apiCallId);
    emit("tool.execution_start", { toolCallId: "tool1", toolName: "native_tool", mcpConfigServerName: "captured-server", arguments: { count: 3 } });
    emit("tool.execution_complete", { toolCallId: "tool1", success: true, result: { content: "native tool",
        contents: [{ type: "image", mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") }],
        uiResource: { uri: "ui://native/app", mimeType: "text/html", text: "<div>native app</div>", _meta: { ui: { csp: {} } } } } });
    while (!rows.has("app:tool1")) { ingest(await watch.next()); }
    const widget = rows.get("app:tool1").widget;
    const action = { stream_id, operation_id: nonce(), message_id: "tool1", record_id: "app:tool1", widget_id: widget.id,
        tool_call_id: "tool1", resource_id: widget.resource.id, resource_version: widget.resource.version,
        name: "tools/call", arguments: { name: "native_action", arguments: { enabled: false } } };
    assert.equal((await exchange("chat-app-action", action)).disposition, "accepted");
    assert.deepEqual(calls.at(-1)[1], { serverName: "captured-server", originServerName: "captured-server", toolName: "native_action", arguments: { enabled: false } });
    assert.equal((await exchange("chat-app-action", { ...action, operation_id: nonce(), resource_version: "stale" })).disposition, "rejected");
    const media = rows.get("result:tool1:media:0").resource;
    const resource = await exchange("chat-resource", { stream_id, resource_id: media.id, version: media.version, offset: 0, max_bytes: 32768 });
    assert.deepEqual(Buffer.from(resource.bytes_base64, "base64"), Buffer.from([1, 2, 3]));
    emit("assistant.turn_start", { turnId: "cancelled-turn" });
    emit("assistant.message_start", { messageId: "cancelled-text" });
    emit("assistant.message_delta", { messageId: "cancelled-text", deltaContent: "**partial answer" });
    emit("assistant.reasoning_delta", { reasoningId: "cancelled-reasoning", deltaContent: "partial reasoning" });
    emit("tool.execution_start", { toolCallId: "cancelled-tool", toolName: "native_pending_tool", arguments: { enabled: false } });
    while (!rows.has("tool:cancelled-tool")) { ingest(await watch.next()); }
    emit("abort", { reason: "user_initiated" });
    emit("assistant.turn_end", { turnId: "cancelled-turn" });
    emit("session.idle", {});
    while (rows.get("tool:cancelled-tool").state !== "cancelled") { ingest(await watch.next()); }
    assert.equal(rows.get("assistant:cancelled-text").state, "cancelled");
    assert.equal(rows.get("assistant:cancelled-text").text, "**partial answer");
    assert.equal(rows.get("reasoning:cancelled-reasoning").state, "cancelled");
    assert.equal(rows.get("reasoning:cancelled-reasoning").text, "partial reasoning");
    assert.equal(rows.get("assistant:part-two").state, "completed", "abort preserves already completed messages");
    assert(!pending.has("form"), "native abort revokes pending response authority");
    emit("assistant.message_delta", { messageId: "cancelled-text", deltaContent: "late suffix" });
    emit("assistant.message", { messageId: "after-cancel", content: "A later native turn still works" });
    while (!rows.has("assistant:after-cancel")) { ingest(await watch.next()); }
    assert.equal(rows.get("assistant:cancelled-text").text, "**partial answer", "late deltas cannot restart a cancelled record");
    reject_input = true;
    const uncertain = { stream_id, operation_id: nonce(), inputs: [{ kind: "text", text: "one uncertain dispatch" }] };
    assert.equal((await exchange("chat-submit", uncertain)).disposition, "uncertain");
    assert.equal((await exchange("chat-submit", uncertain)).disposition, "uncertain");
    assert.equal(calls.filter(item => item[0] === "send" && item[1].prompt === "one uncertain dispatch").length, 1);
    emit("session.context_cleared", { messagesCleared: 4 });
    assert.equal((await watch.next()).unavailable, "copilot_native_history_changed_reselect");
    assert.equal((await exchange("chat-resource", { stream_id, resource_id: media.id, version: media.version, offset: 0, max_bytes: 3 })).available, false);
    assert.equal(snapshot_calls, 1, "native reset must not poll or silently reopen history");
}
finally {
    for (const socket of sockets) { socket.destroy(); }
    await endpoint.close();
    await rm(directory, { recursive: true, force: true });
}
console.log("PASS Copilot packaged native protocol projection fixture");
