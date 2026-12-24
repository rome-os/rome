# Members use the devices through an agent

- **Status**: Accepted
- **Date**: 2026-12-24
- **Concept**: [Access](../design/access.md), [Devices in Rome](../rome-node.md#devices-in-rome)
- **Supersedes in part**: [No member's turn reaches the guardian's own person](no-members-turn-reaches-the-guardians-own-person.md), for devices

## Context

On the dashboard a member lists the devices, opens a computer's folders, and renames or removes a device. In a chat the device actions refused every turn that was not the guardian's. So a member could start a chat in a folder of the guardian's Mac, and the agent there could not read one file of it.

## Decision

What a person may do with a device does not depend on the way in. The device actions run for the guardian and for a member alike, computers and phones, reads and writes. They also run for work that acts for no one person: Rome's own, or a turn of several team members' messages. They refuse someone an app is shared with, a community account and a session that names no one, with a `team_only` error and no approval card.

Personal data that a device has synced to Rome stays the guardian's alone.

## Alternatives

- **Close the dashboard to members instead.** Rejected because a member shares the work of this Rome, and that work happens on its computers.
- **Open computers and keep phones the guardian's.** Rejected by the guardian: the same rule for every device is easier to know.
- **No check at all.** Rejected because an app shared with someone outside the team runs its actions as that person, who could then run a command on the guardian's computer.

## Consequences

A member can ask an agent for what a phone gives live, such as the guardian's calendar, though the same data once synced is refused. The guardian accepted this.

Work with no actor is let in without proof that the team started it. A routine made in a session that names no one has none. An agent that an app's hook runs after someone's turn keeps that person as its actor, because the hook may hand it their words. After a turn that something from outside started, it acts for a session that names no one. Words that a hook only queues, and hands to an agent from a loop of its own, lose their sender.

Future diffs must respect:

- A new action on a device asks the `forTeam` gate core's wiring hands it (`worksForTeam`). An agent tool sets `teamOnly`.
- A way to a device that is open on the dashboard is open to the same people through an agent, and the other way round.
