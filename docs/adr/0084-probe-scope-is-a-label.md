# 84. Probe scope is a label, not a control

## Status

Proposed (2026-12-22). Replaces [ADR-0052](0052-probe-scope-progressive-disclosure.md),
which awaited user confirmation and was rejected in use. Like that record, it
amends the display half of [ADR-0029](0029-probe-context-lenses.md) and
[ADR-0041](0041-disclosure-over-capture.md): the header no longer shows
"Following selection" or a visible `Mesh:` / `Agent:` prefix on the subject,
and Host renders as Host-wide. Their ownership lenses, baselines, selection
resolution, unavailable-context behavior and removal of capture still stand.

## Context

The scope line was a disclosure with a chevron beside the Mesh name. That
pairing is the convention for a picker, so it promised a way to change the
Mesh and instead opened one line repeating the label and adding "Following
selection". The scope was also drawn at the title's size and nearly its
weight, so the header did not say which of the two was the heading.

## Decision

The destination is the header's heading. Its scope follows one type step down
as static text: the Mesh colour bar, the subject name, then any working-tree or
parent-Mesh detail. Assistive technology still receives the lens word. Scope
sits beside the heading when it fits and wraps below it when it does not, in
full, so no tooltip or disclosure is needed to read it. Without a subject it
reads "No Mesh selected" or "No Agent selected".

## Alternatives

- **Make it a Mesh picker.** A Probe always follows the workspace selection
  (ADR-0041), so choosing here would move the sidebar selection and the canvas
  from inside an inspector, or bring back a second, captured subject. The
  sidebar already switches Mesh in one click. An empty Mesh destination keeps
  its inline Mesh list, where choosing is the only next step.
- **Keep the disclosure and restyle it.** Its content was an invariant plus
  text already on screen.
- **Truncate with a tooltip.** That hides the subject from touch and keyboard
  users at the dock's 240px minimum.

## Consequences

Long names add a line to the header at narrow widths. The header loses a focus
stop and its dismissal handling. No persisted state changes.

`tests/unit/probe-panel.test.tsx` pins the label semantics and hierarchy;
`tests/integration/ui-shot-probe-header.steps.mjs` checks every destination at
240px with long names.

Current guidance: [design](../../DESIGN.md#affordances-and-progressive-disclosure),
[Probe architecture](../development/probe-ui.md#probe-context-lenses-issue-1456).
