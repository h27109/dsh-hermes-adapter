# Hermes Android adapter

Host bundle for DeepSeek Harness Web. A registered Hermes device uses the Hermes Android protocol to view and continue the existing DSH Session, answer pending DSH approvals, and manage workspace registrations.

## Install

Use the DSH plugin manager to add this package directory to the target Web profile. The package targets DSH `0.2.2-rc.5`. The Host listens on `127.0.0.1:9132` by default, with Hermes profile `office` mapped to the running Web Host. A separate HTTPS tunnel can forward mobile traffic to this loopback listener.

The default `android` device reads `hermes-adapter.token` from the active DSH profile directory. Generate a random URL-safe token of at least 32 characters, store it in a regular file owned by the Host user with mode `0600`, and paste it into the Android app's **Session token** field. The plugin checks a changed token on each new request and checks open connections for rotation every five seconds.

For multiple devices, configure each device's `id`, allowed `profiles`, `approvals`, `modelManagement`, and unique `credentialRef` in the plugin settings. The credential reference names a secret stored through DSH credentials. Treat a device allowed to view and submit prompts as a trusted operator of the specified DSH profiles. The approval flag controls its ability to answer DSH approvals and questions, execute Host commands, and change the session model from Android. Devices without that flag can query `/permission` and invoke user-visible skills. The separate `modelManagement` flag enables profile-wide default-model changes and Provider credential writes. It is enabled for the default profile-local Android token and must be explicitly granted to additional devices.

Set a device's `workspaceAccess` to a map such as `{ office: [workspace-id] }` to restrict it to registered DSH workspace IDs. The map grants only the listed IDs, and a profile omitted from the map has no workspace grants. Omitting the entire map gives the device profile-wide workspace access. A scoped device can open member sessions, create chats in their registered workspace roots, and browse within its granted workspaces. Approval and question delivery also checks membership. New workspace registrations and ungrouped Bot Chat creation require profile-wide workspace access. DSH keeps ownership of each session's tool permissions.

## History and reconnect

A regular chat open sends a recent window of up to 100 messages. The app fetches earlier history a page at a time. A new socket recovers from a fresh recent window when the old replay cursor is unavailable. A remote profile's bridge retries the private socket and restores its open subscriptions when the backing Host returns. Sending acknowledges DSH queue admission, and subsequent events report progress independently.

## Agent quick chat

Tapping the top-level Agent in the Android home screen opens Hermes' canonical **Bot Chat**. The adapter maps that entry to one durable ordinary DSH Session per profile, using a permitted default directory without registering Project membership. `profiles.list` with `include_sessions: true` returns its actual Session ID so later taps and different devices resume it. The dedicated chat stays hidden from Hermes' normal session list and is retained in DSH. It starts with the profile's default model and subsequently uses DSH's ordinary Session model selection semantics.

Set the local Host's `defaultWorkspace` configuration to a DSH workspace ID (recommended for stability), a unique workspace title, or an absolute directory within authorized workspace roots. For example, the profile's plugin override may contain `config: { defaultWorkspace: empty }`. The choice becomes the Home Folder directory and the fallback for new chats. An explicit Project or directory choice takes precedence for ordinary chats. Office always uses the configured default; an existing Office Session adopts it on the next idle open, retaining its conversation history. If the setting is empty, the existing first available authorized directory fallback applies. A missing, ambiguous, or unauthorized explicit setting reports an error. Each remote profile sets its own default on its backing Host.

## Model thinking

The adapter forwards provider-supplied DSH reasoning separately from reply text, including live deltas and saved assistant messages. To display it in Hermes Android, open **Session Settings → Show in this chat → Thinking**. Expand the Thinking/Thought card for the full text, or turn off **Fold finished turns**. Thinking is available when the selected model produces reasoning.

## Models and providers

The composer Model picker reads the target DSH model catalog, including exact Provider IDs, model IDs and supported reasoning capabilities. Selecting a model or reasoning level in a chat records a Session-local selection. **Settings → Agents → Model** reads and saves the current profile's default through DSH's revisioned `agent-default-model` settings. Auxiliary model slots and Mixture of Agents have no equivalent Hermes-wide setting in DSH.

**Settings → Agents → Providers** lists API-key references attached to the target profile's configured Providers. API keys can be stored, replaced or removed with DSH's credential service. Routes sharing one reference share its value and the app labels them accordingly. The response includes only configured status and fixed redaction. Validation tests the configured custom provider's real model-list endpoint when supported. Catalog-only providers may accept key storage with validation unconfirmed. Hermes Android 1.0.0's Remove Key confirmation clears its dialog state before invoking the removal callback, so the APK does not issue the DELETE request; the authenticated adapter deletion endpoint is implemented and verified, and removal through DSH Web works. An account managed by DSH appears with its actual sign-in status and an instruction to manage sign-in in DSH Web. Custom route creation, model list and base URL editing, OAuth sign-in and account disconnection remain available in DSH Web.

## Task list

Open **Execution** in a Hermes conversation to view the DSH Session's current `todo_write` checklist, including pending, in-progress, and completed tasks. The adapter sends the current list when the conversation opens or reconnects, and forwards subsequent committed updates. A completed turn retains its list until the next turn begins.

## Routines

Hermes Routines reads the selected DSH profile's Schedule catalog and individual tasks through `GET /api/cron/jobs` and `GET /api/cron/jobs/:id`. The list reflects the DSH title, prompt, state, recurrence, next delivery and last delivery. DSH RRULE schedules retain their full recurrence rule. Routines currently supports viewing tasks and details. Creation, edits, pausing, running and run-history integration are outside this read-only interface.

## Slash commands

The Hermes `/` menu reads the selected Session's native DSH command and user-invocable skill catalogs on demand. Plugin registrations, preset scope, and the effective working directory determine the available entries. Commands run through DSH's native command execution API. Skill commands submit their original slash text through the ordinary prompt path. Commands or skills whose names collide with Hermes' built-in actions receive a `/dsh-…` alias where needed. Hermes' `/compact` action calls DSH's native compaction command.

Use `/permission` to show the current DSH permission preset and available choices. An approval-enabled device can execute `/permission read-only`, `/permission workspace-write`, or `/permission danger-full-access` when the target Host offers those presets. `/model` shows the current model and available provider/model routes. Use `/model provider/model [reasoning effort]` to select a route through the same DSH API as the Web model picker. Both commands offer argument completion from the target Host.

Host commands with a Web popup accept their native arguments on mobile. The Web `/file` picker and the browser's automatic `/export` ZIP download require client-side file integration; the mobile command catalog includes the native `/export` request and its acknowledgement.

## Questions and plan review

When a DSH Agent asks a question in a conversation you have open in Hermes, reply in the **Your answer needed** card. Select a single option, select multiple options and tap **Continue**, enter a custom answer, or choose **Skip this question**. For a batch, Hermes shows one card per question. DSH receives the complete answer batch after the last card. Plan reviews show the plan text and DSH's **Approve** and **Keep planning** choices.

The adapter offers questions through DSH's existing answerer waterfall. A connected phone retains unanswered blocking deliveries until the corresponding conversation opens, and reopening on the same connection restores the remaining questions with fresh prompt IDs. DSH cancels other deliveries when an answer is accepted. For timed questions, DSH owns the deadline and the phone can answer a continued question after it appears in the session projection. A queued reply or resolution withdraws the mobile card. Partial answers to blocking batches live on the active connection. Multi-select choices use the APK's JSON-array string representation, so custom text formatted as a JSON array is treated as a selection and validated against the offered choices.

## Configure another profile

Install the same bundle on a second Web Host. Give it a distinct `instanceId`, a private loopback port, and a local Hermes profile. Add a dedicated backend device with `relay: true` and a unique `credentialRef` to authenticate the public adapter. Set up a `remote` entry on the public adapter with the instance's `endpoint`, `credentialRef`, `instanceId`, `expectedDshProfile`, and `upstreamProfile` if it differs from the public name. An optional `readOnlyCredentialRef` can select a separate `relay: true` backend device with `approvals: false`. HTTP and WebSocket relay calls preserve each phone's identity and use the intersection of that phone's grants and the backend credential's grants. Update both Hosts together when enabling this relay contract. Keep the second origin private. When the DSH data should be independent, run each Host with a separate `DSH_HOME`.

`workspaceRoots` lists absolute directories authorized for registering additional mobile projects. Each registered DSH Workspace appears as one Hermes Project with the same ID, title, primary folder, and Session membership. The homepage project tree, Projects management catalog (`projects.tree` and `projects.list`), project conversation details, and Choose Workspace picker read this same registry. Native Hermes projects can group multiple folders and Git worktrees. The adapter represents each DSH Workspace as one directory group, with no inferred Git repository. Existing registered workspaces can be listed and used for new conversations. The DSH Host owns actual paths, membership, session policy, and the live session history.

## Test

Run `npm test` in the package directory. Tests cover the HTTP and WebSocket interface and the adapters' public interfaces. Actual compatibility depends on the DSH and Android versions and the deployment's Tunnel routing.
