# Threat model: signing in to a Rome

Covers signing in through Rome Cloud and switching accounts. The words used here are explained in [writing-guide.md](writing-guide.md).

## Attackers

- **A1. The guardian of another Rome.** Sees all their Rome receives; can send its link to anyone.
- **A2. A member of a Rome.** Can start a sign-in and send its last link to others.
- **A3. Anyone.** Can open any Rome's link, even one created a minute ago.

Not defended against: Rome Cloud itself, or its signing key leaking; whoever controls your browser or your Google, Microsoft or Apple account.

## Trust assumptions

- **S1.** Rome Cloud says "owner" only for the account it created the Rome for. Where Rome Cloud names no owner, Rome falls back on an older, unwritten rule: at a hosted Rome's address, Rome Cloud hands a sign-in only to the owner.
- **S2.** A Rome's configured Rome Cloud address is right, and HTTPS can be trusted.

## Threats

- **T1. Opening a link gives away who you are.** A1 posts a link; you open it while signed in to Rome Cloud; their Rome gets your email though you clicked nothing. **Mitigate:** you say yes once per Rome before your identity goes there; a guardian is never asked. Not yet true.
- **T2. Someone who is not the owner becomes the guardian.** A3 opens a new Rome first, or signs in to a hosted Rome with no recorded owner, and takes it over. **Mitigate:** a hosted Rome makes or links its guardian only on Rome Cloud's word that this account is the owner (S1). A self-hosted Rome is out of scope: its first account becomes its guardian.
- **T3. Someone makes you work inside their account.** A2, or anyone a shared app lets in (A3), sends you the last link of their own sign-in; you work under their name, and they see what you do and type there (login CSRF). The older member callback does not check that a sign-in ends in the browser that started it. Every sign-in that ends there is open to this: the dashboard's member button, the Open link of a Rome shared with you, the fallback when Rome Cloud cannot vouch for any account in one trip, invite links, and shared apps. **Accept:** the attacker cannot reach your account or any other Rome; what you type inside their account is the risk we keep. The single sign-in path replaces the older callback, and the risk ends when the browser no longer reaches it. zhangfan, 2026-12-11. Look again 2026-12-25: if any of these sign-ins still ends at the older callback, add the check to it.
- **T4. Someone hands a Rome a false identity.** A3 copies the code from your address bar, forges Rome Cloud's answer, or replays an old sign-in, to enter as you. **Mitigate:** a Rome takes identity only from Rome Cloud directly, for the sign-in it started. Not yet true for the older member callback (see T3): it does not check the browser, so whoever opens a copied, unused sign-in link first is signed in as you.
- **T5. A removed member still gets in.** The guardian removes A2, but Rome Cloud's copy of the member list still holds them, so Rome Cloud sends them straight back to the Rome. **Mitigate:** only the Rome decides who enters, from its own list; the copy only saves a page.
- **T6. After switching, the new account keeps something of the old one.** Drafts, pinned items, or guardian rights. **Mitigate:** nothing of the old account stays once the new one is in.
