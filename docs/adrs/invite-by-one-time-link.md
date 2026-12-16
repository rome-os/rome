# People join a Rome with the invited email or a one-time link

- **Status**: Accepted
- **Date**: 2026-12-02
- **Concept**: [Access — Invite link](../design/access.md)

## Context

The guardian invites people to share the work of their Rome. A member has nearly the guardian's access, so who gets in matters more than in a team product with many roles.

Before invite links, the guardian typed an email address into Settings and it went on the dashboard allow-list. Nothing reached the person, and the page could not say whether the address would ever work. The person had to sign in to Rome Cloud with exactly that address, and a typo or a second address of theirs left them outside with no sign of why.

The common fix is to tell the inviter whether the address has an account. Any instance credential can call Rome Cloud, and anyone can link an instance, so such an answer would let anyone test which addresses use Rome.

Rome Cloud verifies only who signs in. It issues an identity code to any account that signs in at an instance, and the instance decides whether to let that account in.

## Decision

The team invites with a link that works once, for 7 days. Whoever signs in through it joins with the email they signed in with, and the link ends in the same write. Rome can email the link from its own Rome Mail address.

## Amendment, 2026-12-16

Email delivery can fail before the recipient ever sees the link. The recipient can also sign in to the dashboard with the invited email, even if delivery fails. Rome checks the verified address against pending invites at sign-in. Either way of joining consumes the same invite.

## Alternatives

- **Show whether an address has a Rome Cloud account before inviting it.** Rejected because the answer would work as an account-existence check for anyone who links an instance. It also changes nothing the inviter does: an address without an account is invited the same way.
- **A reusable link, as Slack, Linear and Notion offer.** Rejected because those products pair it with the lowest role or a company email domain. A Rome has no role below member, so a reusable link that leaked would let in everyone who found it.
- **Require the invited email when using the link.** People may use a different sign-in address. The link still lets them join with that address.
- **Send invites from a Rome Cloud system mailbox.** Rejected because it needs a new Rome Cloud API, a rate limit table and a sender. Every Rome linked to Rome Cloud already has its own Rome Mail address, and a reply to the invite then reaches the guardian's Rome.
- **Ask the guardian to approve each person who opens a link.** Rejected because a Rome has one guardian, not a group of admins. A one-time link plus a notice of who joined gives the same control with one step less.

## Consequences

A typo can let the owner of the mistyped address join. The team can revoke the invite before anyone joins. Sending an invite reveals nothing about whether an address has an account.

A forwarded link lets in whoever uses it first. The guardian is told who joined, and removing the member ends their access at once. Removing anyone also ends every pending link, since every member can see them, so the team sends new links to the people still invited.

Future diffs must respect three things. A link never lets in a second person. Nothing that invites answers differently for an address with an account and one without. Direct sign-in requires the invited address. The link accepts another address until either path consumes the invite.
