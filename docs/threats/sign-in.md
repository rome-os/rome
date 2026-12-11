# Threat model: signing in to a Rome

Covers signing in through Rome Cloud and switching accounts. The words used here are explained in [writing-guide.md](writing-guide.md).

## Attackers

- **A1. The guardian of another Rome.** Sees all their Rome receives; can send its link to anyone.
- **A2. A member of a Rome.** Can start a sign-in and send its last link to others.
- **A3. Anyone.** Can open any Rome's link, even one created a minute ago.

Not defended against: Rome Cloud itself, or its signing key leaking; whoever controls your browser or your Google, Microsoft or Apple account.

## Trust assumptions

- **S1.** Rome Cloud says "owner" only for the account it created the Rome for. Not yet true: today it is a hidden rule in both repos.
- **S2.** A Rome's configured Rome Cloud address is right, and HTTPS can be trusted.

## Threats

- **T1. Opening a link gives away who you are.** A1 posts a link; you open it while signed in to Rome Cloud; their Rome gets your email though you clicked nothing. **Mitigate:** you say yes once per Rome before your identity goes there; a guardian is never asked. Not yet true.
- **T2. Someone who is not the owner becomes the guardian.** A3 opens a new Rome first, or signs in to a hosted Rome with no recorded owner, and takes it over. **Mitigate:** a Rome makes or links its guardian only when Rome Cloud says "owner" (S1). Not yet true.
- **T3. A member makes you work inside their account.** A2 sends you the last link of their own sign-in; you work under their name and they see it (login CSRF). **Accept** until the single sign-in path removes the old member path: the attacker must already be a member and gets nothing of yours. zhangfan, 2026-12-11. Look again 2026-12-25.
- **T4. Someone hands a Rome a false identity.** A3 copies the code from your address bar, forges Rome Cloud's answer, or replays an old sign-in, to enter as you. **Mitigate:** a Rome takes identity only from Rome Cloud directly, for the sign-in it started.
- **T5. A removed member still gets in.** The guardian removes A2, but Rome Cloud's copy of the member list still holds them, so Rome Cloud sends them straight back to the Rome. **Mitigate:** only the Rome decides who enters, from its own list; the copy only saves a page.
- **T6. After switching, the new account keeps something of the old one.** Drafts, pinned items, or guardian rights. **Mitigate:** nothing of the old account stays once the new one is in. Not yet true.
