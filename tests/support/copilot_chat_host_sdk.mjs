// Native SDK API stand-in. Its authority lives in the original PTY fixture
// process; managed provider extension code is imported from the real package.
const listeners = new Set();
const pending = new Map();
let sequence = 0;
process.on("message", frame => {
    if (frame.kind === "native-event") {
        for (const listener of [...listeners]) { listener(frame.event); }
    }
    else if (frame.kind === "native-result") {
        const held = pending.get(frame.id);
        if (!held) { throw new Error("Unexpected native fixture result"); }
        pending.delete(frame.id);
        frame.error ? held.reject(new Error(frame.error)) : held.resolve(frame.result);
    }
});

function invoke(method, payload = {})
{
    if (pending.size >= 32 || !process.connected) { throw new Error("Native fixture transport unavailable"); }
    return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        process.send({ kind: "native-call", id, method, payload });
    });
}

export async function joinSession(options)
{
    const result = await invoke("join", { events: options.events,
        permission_enrollment: await options.permissions.onRequest({}) });
    return {
        sessionId: result.session_id,
        on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        getEvents: () => invoke("getEvents"),
        send: payload => invoke("send", payload),
        rpc: {
            ui: { snapshot: () => invoke("ui.snapshot") },
            permissions: { pendingRequests: () => invoke("permissions.pendingRequests") },
        },
    };
}
