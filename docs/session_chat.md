# Live rich chat for the original Copilot CLI

`session-chat@2` uses an eager native Copilot extension. The injected
`@microsoft/copilot-sdk/extension` `joinSession()` joins the original foreground
conversation through its parent-owned transport. It creates no SDK server or
model conversation. The terminal stays alive while Logonomic displays chat.

## Supported launch

Use the native GitHub Copilot CLI **1.0.124 or newer** as a Direct launcher and
explicitly include `--experimental`. Native help must also advertise
`--plugin-dir` and `--experimental`. The installed SDK must supply the live
session event, snapshot and input APIs; the extension fails closed if they are
missing. There is no upper version ceiling.

The add-on does not enable experimental mode or persist native settings. It
adds its indexed plugin directory for this invocation and `--no-auto-update`
to keep the probed executable selected. Model, account/configuration directory,
working directory, permission rules, existing plugins and first-message text
remain native inputs. Copilot still owns folder trust and extension activation.
Approve the native extension prompt if Copilot presents one.

The supported launch starts a fresh interactive session with the existing
verified fresh-session option set. Shell/script launchers, startup resume
selectors, custom-agent selection, prompt mode and unrecognized option shapes
remain ordinary terminal launches with chat unavailable. A later native
`/clear`, reload or foreground session switch stops the old extension process;
its selected chat stream ends and the user must select the new live candidate.
An old selection is never silently retargeted or resumed from disk.

For example, select a Direct launcher whose command is
`/absolute/path/to/copilot --experimental --model <your-native-model>`, start it,
then open Logonomic's chat view and explicitly select **GitHub Copilot CLI**
from that launch's live-conversation list. Type in the shared composer; the
native terminal receives the same user message and native events. Returning to
the terminal or closing the rich view leaves the original conversation alive.

## Native content and operations

| Surface | Native operation and boundary |
| --- | --- |
| Discovery/open | The current extension's native `sessionId` is the only candidate. `open` subscribes before one bounded `getEvents()` snapshot. A different ID is refused without loading history. |
| History/live output | Persisted native event snapshot followed by `session.on` events. Coverage is `retained_window`, because native checkpoints/compaction can replace earlier history. Stable native message, reasoning and tool-call IDs determine blocks, order and revisions. |
| Streaming | Native message/reasoning deltas update in-progress blocks; authoritative final events complete them. If a view opens after an ephemeral prefix was emitted, it waits for the full native final block instead of displaying a suffix as the whole answer. |
| Message boundaries/cancellation | `chunkIndex`/`chunkCount` describe distinct complete messages sharing an `apiCallId`, each with its own `messageId`; they are never concatenated or held incomplete. Native `abort` retains partial text/reasoning and pending tool rows as cancelled, revokes pending responses, and leaves already completed messages intact. |
| Input | `session.send({prompt,attachments,mode:"enqueue"})`. Its message ID proves native admission, not model completion. Images and files use the SDK's actual file-attachment variant with host-selected paths. There is no native audio-input contract. |
| Permissions | Native pending permission events/snapshot and `permissions.handlePendingPermissionRequest`. Only one-time approval and rejection are offered. `success:false` proves another responder already settled the request. |
| Questions/forms | `ui.handlePendingUserInput` and `ui.handlePendingElicitation`. Values retain their JSON types; a legacy question's selected answer and `wasFreeform` remain native fields. Legacy `ask_user` has no cancellation response, so that cancellation is explicitly unavailable. Elicitation supports native cancel and URL completion. |
| Plan approval | The native `exit_plan_mode` request's available actions and `ui.handlePendingExitPlanMode`. The selected action controls native mode; the add-on does not invent an action absent from the request. |
| Media/resources | Native inline images, audio and embedded resources become immutable opaque byte references. Native file paths, remote resource links and omitted binary assets are not read as output-file authority. Complete structured tool results use a JSON resource when larger than the inline limit. |
| MCP Apps | Available only when the original native UI snapshot already reports `supportsMcpApps`. HTML/metadata come from the originating completed tool's `uiResource`. The original tool start captures the server identity. Actions use `mcp.apps.callTool`/`readResource`; browser data cannot replace the server, session or account. Native visibility and permission checks remain authoritative. |

An extension can settle native permissions and UI requests, but Copilot does
not attribute its response as the authenticated owning connection's human
authority for Assisted Permissions. The add-on does not supply a forged
`decisionContext`. This native distinction does not change the explicit
`success` settlement receipt.

Joining explicitly supplies the native permission handler that returns
`{kind:"no-result"}`. In the shipped SDK, an explicit handler enrolls this
connection in permission events; that result defers the decision without
answering or altering the terminal's permission policy. The rich response uses
the pending-request operation only after a human selects an offered decision.

Terminal answers withdraw the same rich request. Reintroduced IDs have newer
revisions. Every response and App action is checked against its selected stream
and exact current request/resource/widget identity. Native history reset,
conversation shutdown, watch loss and relevant MCP server/catalog changes
retire old authority and require a new explicit selection. Closing a view
detaches its observer without disposing or aborting the native session.

## Custody and packaging

The package's `managed-assets@1` record includes the plugin manifest, extension,
vendor projection and shared SDK endpoint asset. The SDK CMake
`SESSION_CHAT_ASSET` input copies the common endpoint into the same indexed
plugin directory; the provider does not duplicate that transport implementation.
The C++ adapter uses `Session_chat_native_bridge` with a host-owned scratch
registration directory. Browser requests cannot select this directory.

The shared endpoint provides authenticated bounded loopback frames, captured
native generation, finite subscriptions, operation deduplication and immutable
resources. Native projection retains at most 16,384 blocks / 8 MiB and 128
pending requests. Snapshot/buffer acquisition is also bounded; capacity failure
ends the view explicitly. Resources are bounded to 256 identities / 64 MiB with
32 KiB reads. A transport failure after native dispatch stays uncertain and
cannot cause automatic replay under another operation ID. A confirmed accepted
action remains accepted if its view closes before output presentation.

## Evidence and limits

The executable source oracle is the SDK and schemas shipped inside official
`@github/copilot` **1.0.124**. The published
[Copilot SDK extension documentation](https://github.com/github/copilot-sdk/blob/e52e1267ec8b2117d10a5533d8956cdc73bd7ff3/nodejs/docs/extensions.md)
and [extension implementation](https://github.com/github/copilot-sdk/blob/e52e1267ec8b2117d10a5533d8956cdc73bd7ff3/nodejs/src/extension.ts)
describe parent-process joining, discovery and native reload lifetime. The
installed declarations are authoritative where development SDK naming differs.

`copilot_chat_preparation` exercises the actual packaged adapter with an explicit
native executable fixture. `copilot_chat_native` imports the packaged production
projection with a deterministic SDK-protocol fixture and checks selection,
intact content/streaming, typed receipts, terminal withdrawal, stale revisions,
opaque media, native App origin, uncertain outcomes and closure. These fixtures
are separate from execution of a stock runtime.

A Linux stock 1.0.124 TUI was also exercised with candidate managed assets and a
controlled loopback OpenAI-compatible service using the CLI's documented BYOK
and offline settings. It produced a native input receipt, streamed and completed
an intact Markdown/Mermaid answer, replayed an operation without a second model
call, and kept the terminal alive after the rich view closed. A second stock
probe answered a native typed form and a tool permission through rich-chat
operations, observed native accepted receipts for both, then continued the
original turn to its completed answer. That observation
does not attest the built provider package or the Logonomic desktop renderer.
A focused stock cancellation run used the original terminal's advertised
Ctrl+C interrupt while model text was streaming. It observed the native `abort`
event, retained the partial rich answer as cancelled, then admitted and completed
another message in the same native conversation. The terminal also survived
closing the rich view. Distinct-message `apiCallId` grouping has declaration and
fixture coverage; that controlled model run did not emit a split response.
Package/host gate results belong in the implementation handoff. Authenticated
external-model/connector calls, Windows, macOS and other runtime versions remain
separate qualification work.
