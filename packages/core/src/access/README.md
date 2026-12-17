# Access

Who may open what: the `Principal` asking (the guardian, a signed-in visitor, or someone not signed in) and the `Permission` on each thing. It also owns guardian and visitor sign-in, and the dashboard allow-list, whose visitors are dashboard admins.

Its domain is the `Access` class in [`access.ts`](access.ts): it answers who has a role in this Rome and which, and which installations are trusted. It knows persons and installations only by id, and depends on nothing. Sessions and app permissions are separate modules of the context.

[`application/`](application/) holds the steps Rome takes on members that need Identity as well: answering the role of an account's person, listing members with their persons and accounts, the guardian's seat being created, inviting and removing a member, saving the invited emails, a member signing in, an agent in the guardian's own Rome Cloud account writing for the first time, a connect signed in as the guardian's own account, and the startup backfill. It depends on Identity. The words are defined in [`docs/design/access.md`](../../../../docs/design/access.md).

[`team-invites.ts`](team-invites.ts) holds invite links: a link works once, for 7 days, and whoever signs in through it joins. The links live in the dashboard allow-list record beside the members' sign-in accounts.
