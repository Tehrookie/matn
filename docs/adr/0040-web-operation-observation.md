# Owner Web observation of Telegram Operation Runs

Status: Accepted for #64.

The repository has one Owner and independent Client Identities. Disclosure decisions
made through Telegram must be visible in Web without transferring Telegram's authority.

An authenticated Web identity with the current `GetOperationRun` action may observe
an Operation Run created by another Client Identity through the existing official read
model. The server obtains the Web channel from the authenticated database principal;
no caller-supplied identity or flag can enable this scope. Foreign observations expose
an empty `allowedActions` list. Commands, event subscriptions, Workflow queries,
Artifact downloads, and Result Cache lookup retain their existing identity boundaries.

Telegram links to Web with only the Operation Run ID. Web polls the read model;
no credential, session token, or callback signature is put into that URL. Removing
`GetOperationRun` from the Web grant immediately removes observation access.

For #130, `GetOperationRunDiagnostics` is a separate opt-in action and remains
same Client Identity only. Web's observation exception applies solely to
`GetOperationRun`, not diagnostics. Granting the new action does not expand this
scope, expose foreign Attempt summaries, add mutation authority, or change Hermes's
allowlist. See [the diagnostics contract](../contracts/operation-diagnostics.md).
