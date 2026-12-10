// Original-PTY native API fixture, not an installed Copilot runtime. The
// packaged production extension is the sole owner of the rich-chat endpoint.
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = fileURLToPath(import.meta.url);
const root = dirname(source);
const configuration = JSON.parse(readFileSync(join(root, "configuration.json"), "utf8"));
if (process.argv[2] === "--fixture-extension") {
    await import(pathToFileURL(process.argv[4]).href);
    process.send({ kind: "extension-ready" });
}
else {
    const args = process.argv.slice(2);
    const position = args.indexOf("--plugin-dir");
    if (position < 0 || !process.env.VNM_COPILOT_CHAT_DIRECTORY) {
        throw new Error("Fixture was not prepared by the actual provider package");
    }
    const extension = realpathSync(join(args[position + 1], "com.github.copilot/extensions/logonomic-chat/extension.mjs"));
    for (const [name, expected] of Object.entries(configuration.extension_files)) {
        const actual = createHash("sha256").update(readFileSync(join(dirname(extension), name))).digest("hex");
        if (actual !== expected) { throw new Error("Prepared managed extension bytes differ from installed package"); }
    }
    const registration_file = join(process.env.VNM_COPILOT_CHAT_DIRECTORY, "native-chat.json");
    let log_count = 0;
    const log = value => {
        const line = JSON.stringify({ ...value, fixture_id: configuration.fixture_id }) + "\n";
        if (++log_count > 512 || Buffer.byteLength(line) > 65536) { throw new Error("Native fixture evidence capacity"); }
        appendFileSync(join(root, "native-events.jsonl"), line);
    };
    log({ event: "runtime_start", pid: process.pid, registration_file, extension,
        extension_sha256: createHash("sha256").update(readFileSync(extension)).digest("hex") });
    let generation = 0;
    let active;
    let ending = false;
    let event_sequence = 0;
    const timers = new Set();
    const schedule = (callback, delay) => {
        const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
        timers.add(timer);
    };
    function emit(holder, type, data, durable = false) {
        const event = { id: `native-${configuration.fixture_id}-${++event_sequence}`,
            timestamp: new Date().toISOString(), parentId: null, type, data };
        if (durable) { holder.history.push(event); }
        if (holder.child.connected) { holder.child.send({ kind: "native-event", event }); }
    }
    function receive(holder, frame) {
        if (frame.kind === "extension-ready") {
            if (!existsSync(registration_file)) { throw new Error("Actual managed extension did not register"); }
            log({ event: "activation_ready", session_id: holder.id, pid: holder.child.pid });
            holder.ready();
            return;
        }
        if (frame.kind !== "native-call") { throw new Error("Invalid fixture native SDK call"); }
        let result;
        if (frame.method === "join") {
            if (frame.payload.events?.streaming !== true || frame.payload.permission_enrollment?.kind !== "no-result") {
                throw new Error("Actual extension native join options changed");
            }
            log({ event: "native_join", session_id: holder.id });
            result = { session_id: holder.id };
        }
        else if (frame.method === "getEvents") {
            log({ event: "native_snapshot", session_id: holder.id });
            result = holder.history;
        }
        else if (frame.method === "ui.snapshot") {
            result = { supportsMcpApps: false, pendingUserInputRequests: [], pendingExitPlanModeRequests: [], pendingElicitationRequests: [] };
        }
        else if (frame.method === "permissions.pendingRequests") { result = { items: [] }; }
        else if (frame.method === "send") {
            log({ event: "rich_input", session_id: holder.id, prompt: frame.payload.prompt,
                mode: frame.payload.mode, attachments: frame.payload.attachments ?? [] });
            const message_id = `input-${configuration.fixture_id}-${event_sequence + 1}`;
            emit(holder, "user.message", { messageId: message_id, content: frame.payload.prompt }, true);
            const response_id = `answer-${configuration.fixture_id}`;
            const text = configuration.expected.assistant_text;
            emit(holder, "assistant.turn_start", { turnId: "fixture-turn" });
            emit(holder, "assistant.message_start", { messageId: response_id });
            emit(holder, "assistant.message_delta", { messageId: response_id, deltaContent: text.slice(0, 256) });
            schedule(() => emit(holder, "assistant.message_delta", { messageId: response_id, deltaContent: text.slice(256) }), 500);
            schedule(() => {
                emit(holder, "assistant.message", { messageId: response_id, content: text, turnId: "fixture-turn" }, true);
                emit(holder, "assistant.turn_end", { turnId: "fixture-turn" });
                emit(holder, "session.idle", {});
                log({ event: "assistant_completed", session_id: holder.id,
                    sha256: createHash("sha256").update(text).digest("hex") });
            }, 1000);
            result = message_id;
        }
        else { throw new Error(`Unexpected native fixture method: ${frame.method}`); }
        holder.child.send({ kind: "native-result", id: frame.id, result });
    }
    async function activate() {
        const holder = { id: `copilot-native-fixture-${configuration.fixture_id}-${++generation}`, history: [] };
        const ready = new Promise(resolve => { holder.ready = resolve; });
        holder.child = fork(source, ["--fixture-extension", holder.id, extension], {
            execArgv: ["--experimental-loader", join(root, "copilot_chat_host_loader.mjs")],
            stdio: ["ignore", "pipe", "pipe", "ipc"],
        });
        log({ event: "extension_start", session_id: holder.id, pid: holder.child.pid });
        holder.child.stdout.on("data", value => process.stdout.write(value));
        holder.child.stderr.on("data", value => process.stderr.write(value));
        holder.child.on("message", frame => {
            try { receive(holder, frame); }
            catch (error) { void failure(error); }
        });
        holder.exited = new Promise(resolve => holder.child.once("exit", (code, signal) => {
            log({ event: "extension_exit", session_id: holder.id, pid: holder.child.pid, code, signal });
            resolve();
        }));
        active = holder;
        await ready;
        process.stdout.write(`Copilot native API fixture ready: ${holder.id}\n`);
    }
    async function stop_activation() {
        if (!active || active.child.exitCode !== null || active.child.signalCode !== null) { return; }
        // Native extension reload terminates the old child. Use that single
        // lifetime signal, without manufacturing a shutdown-event/signal race.
        active.child.kill("SIGTERM");
        await active.exited;
    }
    async function shutdown(code = 0) {
        if (ending) { return; }
        ending = true;
        for (const timer of timers) { clearTimeout(timer); }
        await stop_activation();
        log({ event: "runtime_exit", pid: process.pid, code });
        process.exit(code);
    }
    async function failure(error) {
        log({ event: "failure", message: String(error.message || error) });
        await shutdown(1);
    }
    for (const name of ["SIGTERM", "SIGHUP", "SIGINT"]) { process.once(name, () => { void shutdown(); }); }
    await activate();
    const lines = createInterface({ input: process.stdin });
    let processing = Promise.resolve();
    lines.on("line", line => {
        processing = processing.then(async () => {
            if (line === configuration.expected.terminal_input) {
                log({ event: "terminal_input", session_id: active.id, text: line });
                emit(active, "user.message", { messageId: `terminal-${configuration.fixture_id}`, content: line }, true);
                process.stdout.write("Native fixture recorded original terminal input.\n");
            }
            else if (line === configuration.expected.switch_input) {
                const previous = active.id;
                await stop_activation();
                log({ event: "navigation", from: previous,
                    to: `copilot-native-fixture-${configuration.fixture_id}-${generation + 1}` });
                await activate();
            }
            else if (line.trim()) { throw new Error("Unexpected original-terminal fixture input"); }
        }).catch(failure);
    });
    lines.on("close", () => { void processing.then(() => shutdown()); });
}
