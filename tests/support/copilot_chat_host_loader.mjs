// Test-only injection of Copilot's stock-injected extension SDK interface.
// Every actual managed provider module resolves unchanged from its package.
export async function resolve(specifier, context, next)
{
    if (specifier === "@microsoft/copilot-sdk/extension") {
        return { url: new URL("./copilot_chat_host_sdk.mjs", import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
}
