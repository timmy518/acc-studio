# Lead mode

**English** | [한국어](../ko/lead-mode.md)

[Features](features.md) · [Model tools](agent-tools.md#command_workers)

Send one goal. The lead splits it into tasks, directs the workers, checks their results and writes the final answer. Each worker starts in its own session, even when several use the same model.

## Getting started

1. Choose a conversation or select **＋ New conversation**. Check the working folder and permission.
2. Open **Options ▾ → Lead mode** in the composer. On a phone, open **Permission · folder ▾** first.
3. Under **Lead model**, choose Claude, Codex or Antigravity, then the model and effort. You choose the lead in both modes.
4. Choose **Manual** or **Automatic**, then **Apply**. Applying the settings starts no turns.
5. Check the green strip above the input box. Enter the goal and the criteria for completion, then press **Send**.

<p align="center">
  <img src="../images/en/dark/chat-lead-composer.png" alt="Composer showing the lead and worker count" width="100%">
</p>

For example, “Review coupon and rounding rules before release. Test boundary values for each rule. If a test fails, include the steps to reproduce it and the results after the fix.”

## Manual

<p align="center">
  <img src="../images/en/dark/chat-lead-manual.png" alt="Two workers using the same GPT model with different reasoning efforts" width="692">
</p>

- Each row represents one worker. Choose a model and effort and optionally enter a role. **Duplicate** adds a copy. Use **Remove** or **＋ Add worker** to change the roster.
- For example, assign coupon review to one GPT worker at `high` and rounding tests to another at `medium`. Workers can use the same model as the lead.
- The lead gives instructions to numbered slots. Each slot runs one task at a time. The lead must use your selected models and efforts and assign at least one task to every slot.

## Automatic

<p align="center">
  <img src="../images/en/dark/chat-lead-auto.png" alt="Letting the lead choose workers and effort" width="692">
</p>

The lead decides how many workers to use and chooses a model and effort for each task. It receives guidance to prefer low effort for simple checks, medium for implementation and high for difficult design or verification. The lead makes the actual choice. The server checks model availability, supported effort and remaining quota. It rejects the entire batch before launch if a task lacks a difficulty rating or rationale, or uses an unsupported combination. Antigravity uses the model identifier that includes the effort level.

## Following and stopping work

<p align="center">
  <img src="../images/en/dark/chat-lead-running.png" alt="The lead and two workers showing models, reasoning efforts, roles and reasons for selection" width="100%">
</p>

- Below the lead card, follow each numbered task’s model, role, progress and result. Automatic mode also shows difficulty and the reason for the choice. Reopen the conversation to find assignment details on the answer cards.
- The lead can message or stop a specific running worker. After collecting a result, it can give the worker another assignment in the same session or start a fresh task. Each run counts toward the provider’s usage.
- **Stop** on a worker card stops that job. **Stop** on the lead card also cancels its running and queued workers. Files already written remain in place.
- If the lead skips required assignments or finishes before collecting every result, the window marks the turn as failed and stops outstanding workers. A collected result can report a failure. Check the final answer and verification results for how the lead handled it.
- **Turn off lead mode** takes effect on the next send. Switching conversations, choosing **Multiple models** or reloading also turns it off. This browser remembers your last mode and manual roster. While lead mode is on, changing the composer model selects the lead for your next request.

## Permissions and capacity

- **Workers share a folder.** Their sessions are independent. Editing the same file can cause conflicts, so the lead is instructed to divide file ownership. Worker permission defaults to read-only. The lead can request Safe or Auto for edits, capped at its own permission.
- **There is no fixed roster size.** The concurrency setting applies to both leads and workers. Choose at least two slots or Unlimited for a lead and workers on the same provider. Tasks queue when capacity runs out. If leads alone occupy every slot for a provider, the server rejects assignments that cannot make progress.
- Delegation depth, calls per turn, subscription reserves in Settings and provider limits still apply. Leading requires a local CLI with window tools. Antigravity print mode cannot lead. Regular `delegate`, teams, debates and sending to multiple models work independently.

<details>
<summary>Phone layout</summary>

<img src="../images/en/dark/chat-lead-mobile.png" alt="Choosing a lead and workers on a phone" width="360">

</details>
