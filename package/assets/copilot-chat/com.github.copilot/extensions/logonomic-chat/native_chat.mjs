import { basename, isAbsolute } from "node:path";
import { Native_chat_projection, start_native_chat_endpoint } from "./session_chat_native_endpoint.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const clone = value => JSON.parse(JSON.stringify(value));
const size = value => Buffer.byteLength(JSON.stringify(value));
const feature = (id, available = true, reason = "copilot_native_operation_unavailable") =>
    available ? { id, available } : { id, available, reason };
const unavailable = reason => ({ disposition: "unavailable", reason });
const rejected = reason => ({ disposition: "rejected", reason });
const accepted = receipt => ({ disposition: "accepted", data: {}, ...(receipt ? { receipt } : {}) });

function binary(value)
{
    if (typeof value !== "string" || value.length > 12 * 1024 * 1024 ||
        value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
    {
        throw new Error("copilot_native_binary_invalid");
    }
    return Buffer.from(value, "base64");
}

function record(id, message_id, role, kind, text = "", state = "completed", turn_id = "")
{
    return { id, message_id, turn_id, role, phase: "unknown", kind, state, label: "", text, tool_call_id: "", data: {} };
}

class Copilot_view
{
    constructor(session, emit, signal)
    {
        this.session = session;
        this.projection = new Native_chat_projection(emit);
        this.rows = new Map();
        this.pending = new Map();
        this.widgets = new Map();
        this.tools = new Map();
        this.final_messages = new Set();
        this.seen_events = new Set();
        this.captured_turns = new Set();
        this.buffer = [];
        this.buffer_size = 0;
        this.loading = true;
        this.closed = false;
        this.busy = false;
        this.apps = false;
        this.turn_id = "";
        this.remove_listener = session.on(event => this.on_event(event));
        signal.addEventListener("abort", () => this.close(), { once: true });
    }

    features()
    {
        return [
            ...["text", "markdown", "reasoning", "tools", "image", "audio", "video", "file", "resources", "input_text", "input_image", "input_file"].map(id => feature(id)),
            feature("input_audio", false, "copilot_send_has_no_audio_input_contract"),
            feature("approval", typeof this.session.rpc?.permissions?.handlePendingPermissionRequest === "function"),
            feature("form", typeof this.session.rpc?.ui?.handlePendingElicitation === "function"),
            feature("choice", typeof this.session.rpc?.ui?.handlePendingUserInput === "function"),
            feature("url", typeof this.session.rpc?.ui?.handlePendingElicitation === "function"),
            feature("widgets", this.apps, "copilot_native_mcp_apps_disabled_or_unavailable"),
        ];
    }

    publish()
    {
        if (this.closed || this.loading) {
            return;
        }
        this.projection.publish([...this.rows.values()], [...this.pending.values()].map(item => item.public), {
            history_complete: true,
            // Event checkpoints and native compaction can replace earlier history.
            history_coverage: "retained_window",
            features: this.features(),
            input_available: true,
        });
        if (this.projection.closed) {
            this.close();
        }
    }

    fail(reason)
    {
        this.projection.fail(reason);
        this.close();
    }

    close()
    {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.remove_listener?.();
        this.projection.close();
        this.rows.clear();
        this.pending.clear();
        this.widgets.clear();
        this.buffer = [];
        // Never dispose/abort the parent-owned Copilot session on a view close.
    }

    on_event(event)
    {
        if (this.closed || event.agentId) {
            return;
        }
        try {
            if (event.type === "assistant.turn_start") {
                this.captured_turns.add(event.data.turnId);
            }
            if (this.loading) {
                this.buffer_size += size(event);
                if (this.buffer.length >= 16384 || this.buffer_size > 8 * 1024 * 1024) {
                    throw new Error("copilot_native_capture_capacity");
                }
                this.buffer.push(clone(event));
            }
            else {
                this.apply(event, false);
                this.publish();
            }
        }
        catch {
            this.fail("copilot_native_projection_unavailable");
        }
    }

    async acquire()
    {
        try {
            // Subscribe first. Only this bounded initial acquisition reads history;
            // all later changes arrive through the original native event stream.
            const [events, ui, permissions] = await Promise.all([
                this.session.getEvents(), this.session.rpc.ui.snapshot(), this.session.rpc.permissions.pendingRequests(),
            ]);
            if (this.closed) {
                return;
            }
            if (!Array.isArray(events) || events.length > 16384 || size(events) > 8 * 1024 * 1024 ||
                !object(ui) || !Array.isArray(permissions?.items) || size([ui, permissions]) > 1024 * 1024)
            {
                throw new Error("copilot_native_snapshot_capacity");
            }
            this.apps = ui.supportsMcpApps === true && typeof this.session.rpc?.mcp?.apps?.callTool === "function" &&
                typeof this.session.rpc.mcp.apps.readResource === "function";
            let retained = [];
            for (const event of events) {
                if (event.type === "session.context_cleared") {
                    retained = [];
                }
                else if (event.type === "session.snapshot_rewind") {
                    const index = retained.findIndex(item => item.id === event.data.upToEventId);
                    if (index < 0) {
                        throw new Error("copilot_native_rewind_boundary_unavailable");
                    }
                    retained = retained.slice(0, index + 1);
                }
                else {
                    retained.push(event);
                }
            }
            for (const event of retained) {
                if (!event.agentId) {
                    this.apply(event, true);
                }
            }
            this.pending.clear();
            for (const item of permissions.items) {
                this.request("permission", item.requestId, item.request);
            }
            for (const item of ui.pendingUserInputRequests ?? []) {
                this.request("user_input", item.requestId, item.request);
            }
            for (const item of ui.pendingElicitationRequests ?? []) {
                this.request("elicitation", item.requestId, item.request);
            }
            for (const item of ui.pendingExitPlanModeRequests ?? []) {
                this.request("exit_plan_mode", item.requestId, item.request);
            }
            this.busy = ui.agentTurnActive || ui.processing;
            for (const event of this.buffer) {
                this.apply(event, false);
            }
            this.buffer = [];
            this.buffer_size = 0;
            this.loading = false;
            this.publish();
        }
        catch {
            this.fail("copilot_native_snapshot_unavailable");
        }
    }

    put(row, data = undefined)
    {
        this.rows.set(row.id, data === undefined ? row : this.projection.data(row, data));
    }

    media(parent, blocks)
    {
        for (const [index, item] of (blocks ?? []).entries()) {
            const id = `${parent.id}:media:${index}`;
            let content;
            let mime;
            if (item.type === "image" || item.type === "audio" || item.type === "blob") {
                if (item.data === undefined) {
                    continue;
                }
                content = binary(item.data);
                mime = item.mimeType;
            }
            else if (item.type === "resource" && object(item.resource)) {
                const source = item.resource;
                content = typeof source.text === "string" ? Buffer.from(source.text) :
                    typeof source.blob === "string" ? binary(source.blob) : undefined;
                mime = source.mimeType || "application/octet-stream";
            }
            if (!content || typeof mime !== "string") {
                continue;
            }
            const kind = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" :
                mime.startsWith("video/") ? "video" : "file";
            const row = record(id, parent.message_id, parent.role, kind, "", "completed", parent.turn_id);
            row.label = item.displayName || "";
            row.resource = this.projection.resource(content, mime);
            this.put(row);
        }
    }

    request(type, id, native)
    {
        if (typeof id !== "string" || !object(native) || this.pending.size >= 128 && !this.pending.has(id)) {
            throw new Error("copilot_native_request_invalid");
        }
        const request = { id, kind: "form", message_id: "", record_id: "", title: "", prompt: "", data: {}, response_available: true };
        let data;
        if (type === "permission") {
            request.kind = "approval";
            request.title = "Copilot permission";
            data = { decisions: [
                { id: "once", label: "Allow once", value: "approve-once" },
                { id: "reject", label: "Reject", value: "reject" },
            ], detail: native };
            request.response_available = typeof this.session.rpc?.permissions?.handlePendingPermissionRequest === "function";
        }
        else if (type === "user_input") {
            request.title = "Copilot question";
            request.prompt = native.question;
            if (native.choices?.length && native.allowFreeform === false) {
                request.kind = "choice";
                data = { questions: [{ id: "answer", label: "Answer", prompt: native.question, multiple: false,
                    options: native.choices.map(value => ({ label: value, value })) }] };
            }
            else {
                data = { schema: { type: "object", properties: { answer: { type: "string", title: "Answer",
                    ...(native.choices?.length ? { examples: native.choices } : {}) } }, required: ["answer"], additionalProperties: false } };
            }
            request.response_available = typeof this.session.rpc?.ui?.handlePendingUserInput === "function";
        }
        else if (type === "elicitation") {
            request.title = "Copilot input";
            request.prompt = native.message;
            if (native.mode === "url") {
                request.kind = "url";
                data = { url: native.url };
            }
            else {
                data = { schema: native.requestedSchema };
            }
            request.response_available = typeof this.session.rpc?.ui?.handlePendingElicitation === "function";
        }
        else if (type === "exit_plan_mode") {
            request.kind = "approval";
            request.title = "Copilot plan";
            request.prompt = native.summary;
            data = { detail: { plan: native.planContent }, decisions: [
                ...native.actions.map(value => ({ id: value, label: value.replaceAll("_", " "), value })),
                { id: "reject", label: "Request changes", value: "reject" },
            ] };
            request.response_available = typeof this.session.rpc?.ui?.handlePendingExitPlanMode === "function";
        }
        else {
            return;
        }
        if (!request.response_available) {
            request.response_reason = "copilot_native_response_unavailable";
        }
        this.projection.data(request, data);
        this.pending.set(id, { type, native: clone(native), public: request, responding: false });
    }

    apply(event, history)
    {
        if (!object(event) || typeof event.id !== "string" || !object(event.data)) {
            throw new Error("copilot_native_event_invalid");
        }
        if (this.seen_events.has(event.id)) {
            return;
        }
        if (this.seen_events.size >= 65536) {
            throw new Error("copilot_native_event_capacity");
        }
        this.seen_events.add(event.id);
        const data = event.data;
        const type = event.type;
        if (type === "session.shutdown") {
            if (!history) {
                this.fail("copilot_native_conversation_closed");
            }
            return;
        }
        if (["session.snapshot_rewind", "session.context_cleared", "session.truncation"].includes(type)) {
            // A live rewind revokes all old authority; reopening takes one new
            // native snapshot. It never silently retargets or polls history.
            if (!history) {
                this.fail("copilot_native_history_changed_reselect");
            }
            return;
        }
        if (this.widgets.size && ["session.mcp_servers_loaded", "mcp.tools.list_changed", "mcp.resources.list_changed"].includes(type) && !history) {
            this.fail("copilot_native_app_authority_changed_reselect");
            return;
        }
        if (type === "assistant.turn_start") {
            this.turn_id = data.turnId;
            this.busy = true;
        }
        else if (type === "assistant.turn_end" || type === "session.idle") {
            this.busy = false;
        }
        else if (type === "abort") {
            // The root native abort finalizes every captured partial stream and
            // pending tool in this session. Keep its partial content; idle or
            // turn_end alone is not evidence of a completed answer.
            this.busy = false;
            for (const row of this.rows.values()) {
                if (row.state === "in_progress") {
                    this.put({ ...row, state: "cancelled" });
                    if (["markdown", "reasoning"].includes(row.kind)) {
                        this.final_messages.add(row.message_id);
                    }
                }
            }
            this.pending.clear();
        }
        else if (type === "user.message") {
            const id = data.messageId || event.id;
            const row = record(`user:${id}`, id, "user", "markdown", data.content, "completed", data.turnId || "");
            this.put(row, { source: data.source || "user", ...(data.attachments ? { attachments: data.attachments } : {}) });
            this.media(row, data.attachments);
        }
        else if (type === "assistant.message_start") {
            if (!this.final_messages.has(data.messageId)) {
                const row = record(`assistant:${data.messageId}`, data.messageId, "assistant", "markdown", "", "in_progress", this.turn_id);
                row.phase = ["final", "commentary"].includes(data.phase) ? data.phase : "unknown";
                this.put(row);
            }
        }
        else if (type === "assistant.message_delta" || type === "assistant.reasoning_delta") {
            const reasoning = type === "assistant.reasoning_delta";
            const id = reasoning ? data.reasoningId : data.messageId;
            const key = `${reasoning ? "reasoning" : "assistant"}:${id}`;
            let prior = this.rows.get(key);
            if (reasoning && !prior && this.captured_turns.has(this.turn_id) && !this.final_messages.has(id)) {
                prior = record(key, id, "assistant", "reasoning", "", "in_progress", this.turn_id);
            }
            // A view first opened in the middle of a response lacks the earlier
            // ephemeral prefix. Wait for its authoritative complete message.
            if (prior?.state === "in_progress" && !this.final_messages.has(id)) {
                this.put({ ...prior, text: prior.text + data.deltaContent });
            }
        }
        else if (type === "assistant.message" || type === "assistant.reasoning") {
            const reasoning = type === "assistant.reasoning";
            const id = reasoning ? data.reasoningId : data.messageId;
            // chunkIndex/chunkCount describe distinct messages separated by
            // reasoning boundaries in one apiCallId. Each messageId already
            // carries complete content; they are not fragments of one row.
            const row = record(`${reasoning ? "reasoning" : "assistant"}:${id}`, id, "assistant",
                reasoning ? "reasoning" : "markdown", data.content, "completed", data.turnId || this.turn_id);
            row.phase = ["final", "commentary"].includes(data.phase) ? data.phase : "unknown";
            this.put(row, { ...(data.apiCallId ? { apiCallId: data.apiCallId } : {}),
                ...(data.chunkIndex !== undefined ? { chunkIndex: data.chunkIndex } : {}),
                ...(data.chunkCount !== undefined ? { chunkCount: data.chunkCount } : {}) });
            this.final_messages.add(id);
        }
        else if (type === "tool.execution_start") {
            this.tools.set(data.toolCallId, clone(data));
            const row = record(`tool:${data.toolCallId}`, data.toolCallId, "assistant", "tool_call", "", "in_progress", data.turnId || this.turn_id);
            row.tool_call_id = data.toolCallId;
            row.label = data.toolTitle || data.toolName;
            this.put(row, { name: data.toolName, arguments: data.arguments ?? {} });
        }
        else if (type === "tool.execution_complete") {
            const start = this.tools.get(data.toolCallId);
            const call = this.rows.get(`tool:${data.toolCallId}`);
            const state = data.success ? "completed" : "failed";
            if (call) {
                this.put({ ...call, state });
            }
            const row = record(`result:${data.toolCallId}`, data.toolCallId, "tool", "tool_result",
                data.result?.detailedContent ?? data.result?.content ?? data.error?.message ?? "", state, data.turnId || this.turn_id);
            row.tool_call_id = data.toolCallId;
            row.label = start?.toolTitle || start?.toolName || "";
            this.put(row, { success: data.success, ...(data.result ? { result: data.result } : {}), ...(data.error ? { error: data.error } : {}) });
            this.media(row, data.result?.contents);
            const ui = data.result?.uiResource;
            const server = start?.mcpConfigServerName || start?.mcpServerName;
            if (this.apps && server && ui && (typeof ui.text === "string" || typeof ui.blob === "string")) {
                const resource = this.projection.resource(typeof ui.text === "string" ? Buffer.from(ui.text) : binary(ui.blob), ui.mimeType);
                const widget = record(`app:${data.toolCallId}`, data.toolCallId, "tool", "widget", "", state, row.turn_id);
                widget.tool_call_id = data.toolCallId;
                widget.widget = { id: `app:${data.toolCallId}`, tool_call_id: data.toolCallId, resource,
                    data: { tool_input: start.arguments ?? {}, tool_result: {
                        content: data.result.contents ?? [{ type: "text", text: data.result.content }],
                        ...(data.result.structuredContent !== undefined ? { structuredContent: data.result.structuredContent } : {}),
                        ...(data.result.mcpResultMeta ? { _meta: data.result.mcpResultMeta } : {}),
                    }, metadata: ui._meta ?? {}, csp: ui._meta?.ui?.csp ?? {}, permissions: ui._meta?.ui?.permissions ?? {},
                    action_names: ["tools/call", "resources/read"], capabilities: { tools: {}, resources: {} } } };
                this.put(widget);
                this.widgets.set(widget.id, { server, widget });
            }
        }
        else if (type === "permission.requested" && !data.resolvedByHook) {
            this.request("permission", data.requestId, data.promptRequest || data.permissionRequest);
        }
        else if (["user_input.requested", "elicitation.requested", "exit_plan_mode.requested"].includes(type)) {
            this.request(type.split(".")[0], data.requestId, data);
        }
        else if (["permission.completed", "user_input.completed", "elicitation.completed", "exit_plan_mode.completed"].includes(type)) {
            this.pending.delete(data.requestId);
        }
        else if (type === "session.error") {
            this.put(record(`error:${event.id}`, event.id, "system", "text", data.message, "failed", data.turnId || this.turn_id));
        }
    }

    async submit(payload, context)
    {
        if (this.closed || this.loading) {
            return unavailable("copilot_native_view_unavailable");
        }
        const text = [];
        const attachments = [];
        for (const input of payload.inputs) {
            if (input.kind === "text") {
                text.push(input.text);
            }
            else if (["image", "file"].includes(input.kind) && typeof input.path === "string" && isAbsolute(input.path)) {
                attachments.push({ type: "file", path: input.path, displayName: basename(input.path) });
            }
            else {
                return rejected("copilot_native_input_unsupported");
            }
        }
        context.dispatched();
        const receipt = await this.session.send({ prompt: text.join("\n"), attachments, mode: "enqueue" });
        return typeof receipt === "string" && receipt ? accepted(receipt) :
            { disposition: "uncertain", reason: "copilot_native_admission_receipt_missing" };
    }

    async respond(payload, context)
    {
        const held = this.pending.get(payload.request_id);
        const current = this.projection.requests.get(payload.request_id);
        if (this.closed || !held || !current || current.revision !== payload.revision || !current.response_available) {
            return rejected("copilot_native_request_stale");
        }
        if (held.responding) {
            return unavailable("copilot_native_request_in_flight");
        }
        const cancel = payload.kind === "cancel";
        const response = payload.response;
        let method;
        let args;
        if (held.type === "permission") {
            const decision = cancel ? "reject" : response.decision;
            if (!["approve-once", "reject"].includes(decision)) {
                return rejected("copilot_native_decision_invalid");
            }
            method = this.session.rpc.permissions.handlePendingPermissionRequest;
            args = { requestId: payload.request_id, result: { kind: decision } };
        }
        else if (held.type === "user_input") {
            // The legacy ask_user response has no native cancellation token.
            if (cancel) {
                return unavailable("copilot_native_question_cancel_unavailable");
            }
            const answer = held.public.kind === "choice" ? response.answers?.answer : response.answer;
            if (typeof answer !== "string" || held.native.allowFreeform === false && !held.native.choices?.includes(answer)) {
                return rejected("copilot_native_answer_invalid");
            }
            method = this.session.rpc.ui.handlePendingUserInput;
            args = { requestId: payload.request_id, response: { answer, wasFreeform: !held.native.choices?.includes(answer) } };
        }
        else if (held.type === "elicitation") {
            method = this.session.rpc.ui.handlePendingElicitation;
            args = { requestId: payload.request_id, result: cancel ? { action: "cancel" } :
                held.native.mode === "url" ? { action: "accept" } : { action: "accept", content: response } };
        }
        else if (held.type === "exit_plan_mode") {
            const decision = cancel ? "reject" : response.decision;
            if (decision !== "reject" && !held.native.actions.includes(decision)) {
                return rejected("copilot_native_plan_decision_invalid");
            }
            method = this.session.rpc.ui.handlePendingExitPlanMode;
            args = { requestId: payload.request_id, response: decision === "reject" ? { approved: false } :
                { approved: true, selectedAction: decision, autoApproveEdits: decision === "autopilot" || decision === "autopilot_fleet" } };
        }
        else {
            return unavailable("copilot_native_response_unavailable");
        }
        held.responding = true;
        context.dispatched();
        const result = await method(args);
        if (typeof result?.success !== "boolean") {
            return { disposition: "uncertain", reason: "copilot_native_response_receipt_missing" };
        }
        if (!this.closed && this.pending.get(payload.request_id) === held) {
            this.pending.delete(payload.request_id);
            this.publish();
        }
        return result.success ? accepted(payload.request_id) : rejected("copilot_native_request_already_resolved");
    }

    async app_action(payload, context)
    {
        const held = this.widgets.get(payload.record_id);
        const widget = held?.widget.widget;
        if (this.closed || !this.apps || !held || held.widget.message_id !== payload.message_id ||
            widget.id !== payload.widget_id || widget.tool_call_id !== payload.tool_call_id ||
            widget.resource.id !== payload.resource_id || widget.resource.version !== payload.resource_version)
        {
            return rejected("copilot_native_app_stale");
        }
        const args = payload.arguments;
        let invoke;
        if (payload.name === "tools/call" && object(args) && typeof args.name === "string" &&
            Object.keys(args).every(key => ["name", "arguments"].includes(key)) && (args.arguments === undefined || object(args.arguments)))
        {
            invoke = () => this.session.rpc.mcp.apps.callTool({ serverName: held.server, originServerName: held.server,
                toolName: args.name, arguments: args.arguments ?? {} });
        }
        else if (payload.name === "resources/read" && object(args) && typeof args.uri === "string" && Object.keys(args).length === 1) {
            invoke = () => this.session.rpc.mcp.apps.readResource({ serverName: held.server, uri: args.uri });
        }
        else {
            return rejected("copilot_native_app_action_invalid");
        }
        context.dispatched();
        const data = await invoke();
        const result = accepted();
        if (this.closed) {
            return result;
        }
        try {
            this.projection.data(result, data);
            return { result, resources: this.projection.added_resources.splice(0) };
        }
        catch {
            // An acknowledged native action stays accepted if output exceeds
            // custody limits. Retire the view instead of inventing a retry.
            this.fail("copilot_native_app_result_capacity");
            return result;
        }
    }
}

export async function start_copilot_chat(session, registration_file)
{
    if (typeof session.sessionId !== "string" || typeof session.on !== "function" ||
        typeof session.getEvents !== "function" || typeof session.send !== "function" ||
        typeof session.rpc?.ui?.snapshot !== "function" || typeof session.rpc?.permissions?.pendingRequests !== "function")
    {
        throw new Error("copilot_native_session_contract_unavailable");
    }
    const views = new Set();
    const endpoint = await start_native_chat_endpoint({
        registration_file,
        list(payload) {
            return payload.cursor ? { available: false, reason: "copilot_native_cursor_invalid" } :
                { available: true, candidates: [{ id: session.sessionId, title: "GitHub Copilot CLI" }], cursor: "", more: false };
        },
        async open(payload, authority, emit, signal) {
            if (payload.conversation_id !== session.sessionId || signal.aborted) {
                return { result: { available: false, reason: "copilot_native_conversation_unavailable" } };
            }
            const view = new Copilot_view(session, emit, signal);
            views.add(view);
            await view.acquire();
            if (view.closed) {
                views.delete(view);
                return { result: { available: false, reason: "copilot_native_snapshot_unavailable" } };
            }
            return {
                result: { available: true, stream_id: payload.stream_id, conversation_id: session.sessionId,
                    title: "GitHub Copilot CLI", features: view.features(), input_available: true },
                close() { views.delete(view); view.close(); },
                submit: (request, context) => view.submit(request, context),
                respond: (request, context) => view.respond(request, context),
                app_action: (request, context) => view.app_action(request, context),
                read_resource: request => view.projection.read_resource(request),
            };
        },
    });
    const remove_listener = session.on(event => {
        if (event.type === "session.shutdown") {
            void endpoint.close();
        }
    });
    return { async close() { remove_listener(); for (const view of views) { view.close(); } await endpoint.close(); } };
}
