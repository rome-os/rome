# No member's turn reaches the guardian's own person

- **Status**: Accepted
- **Date**: 2026-12-16
- **Concept**: [Access](../design/access.md), [Personal data](../personal-data.md)
- **Supersedes in part**: the sentence "A dashboard admin reads the guardian's personal data and device connections" in [A dashboard admin has the guardian's access](a-dashboard-admin-has-the-guardians-access.md), for agent turns

## Context

[Access, requirement 5](../product/access/between-concepts.md) says a member never reaches what belongs to the guardian as a person, such as their personal data and their devices. The earlier decision let a dashboard admin read both, and no agent action asked whose turn it was, so a member's chat could read the guardian's health data or run a command on the guardian's phone.

## Decision

The personal-data and device actions refuse any turn that is not for the guardian, with a `guardian_only` error, and read or change nothing. A refused call shows no approval card, so a member cannot approve it themselves. Work no person started carries no actor and still acts for the guardian.

## Alternatives

- **Check once at the border, as every other access check does.** Rejected because a turn let in for a member may still call any action its agent has, and only the action knows it touches the guardian's own person.

## Consequences

The `/api` routes are an open question. `GET /api/personal-data/*` and `GET /api/device-connections` still answer a dashboard admin's signed-in session, and `PATCH` and `DELETE /api/devices/:deviceId` still let one rename or remove a device.

Future diffs must respect:

- A new action on the guardian's personal data or devices refuses a turn whose actor is not the guardian. An agent tool sets `guardianOnly`.
- The check is "not the guardian", so an actor kind added later is refused until someone decides otherwise.
