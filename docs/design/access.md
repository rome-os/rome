# Access

## Purpose

Access decides who may use this Rome: in the dashboard, by talking to its agents from a platform such as Slack, and in an app that the guardian shares with people outside. For that it keeps the role of each person and signs people in.

## Concepts

A Rome has one **guardian**, the person it serves. To let another person use this Rome too, the guardian **invites** that person with an **invite link**, and the person becomes a **member**. Whoever signs in through the link joins with the email address they signed in with. Rome can email the link from its own Rome Mail address, and that address only delivers the link. Guardian and member are the two **roles**. A role determines the **access** that a person has: what the person can see and do in this Rome. Someone without a role has no access, with one exception: an app that the guardian shares.

To apply a role, Rome must first know which person is asking. At the dashboard, the person **signs in**, which proves their email address, and Rome finds the person that the address belongs to. A message from a platform such as Slack arrives without a sign-in to Rome, so Rome finds the person that the sending account belongs to. For example, a member writes to Rome from their Slack account, and Rome acts on the message because that Slack account belongs to the member.

An app can also be shared with people outside this Rome. The guardian **shares** the app with anyone who has the link, or with the people on a list of email addresses. A **visitor** is someone without a role who opens a shared app.

| Word | What it is |
| --- | --- |
| Guardian | The one person this Rome serves. Everything in this Rome is open to the guardian. |
| Member | A person who was invited, until they are removed. |
| Role | Guardian or member. A person has one role or none, and the role determines the person's access. |
| Invite, remove | To make a person a member, and to end it. |
| Invite link | A link that makes the first person who signs in through it a member. It works once and for 7 days, and the team can end it sooner. |
| Access | What someone can see and do in this Rome: in the dashboard, in an app, and by a message, a command or a button press from one of their accounts. |
| Sign in | To prove at the dashboard which email address someone has. Rome Cloud verifies the address. |
| Share | The setting on one app that says who may open it without a role: nobody, the people on a list of email addresses, or anyone with the link. |
| Visitor | Someone without a role who opens a shared app. Rome keeps no person for a visitor. |

## Constraints

- **A Rome has at most one guardian, and the guardian's role never ends.** No second person becomes guardian, and the guardian is never removed or made a member. Case: a request to remove the guardian is refused.
- **An invite link lets in one person.** Case: a second person who signs in through a link that someone already used is refused, and a member who signs in through it leaves it working.
- **Removing a member ends every pending invite link.** Every member sees the pending links, so a link kept by a removed member would let them back in. Case: a member is removed, and the link they copied the day before answers that it is gone.
- **Inviting never tells whether an address has a Rome Cloud account.** Case: an invite to an address without an account is sent and listed the same way as one to an address with an account.
- **Whoever was not let in stays out.** Without a role, someone has access only to an app that the guardian shared, and when Rome cannot tell who is asking, the answer is no. Case: an app shared with anyone who has the link opens that app only, never the dashboard.
- **The last decision counts at once.** Access answers from the roles and the shares as they are when it is asked, and it keeps no earlier answer. Case: a member who was removed a minute ago is refused at their next request.
- **Everything is closed unless someone opened it on purpose.** What is open, such as the dashboard's page and its assets, holds nothing private. Case: a new API route needs a sign-in without anyone writing a check for it, and an app can open its own webhook paths to anyone, and nothing else.
- **Rome protects a sign-in against the usual web attacks.** It does not believe what a request says about who sent it, and it refuses a request that another website makes from a signed-in browser. Case: a page on another site that tries to open the terminal with the guardian's session is refused.

## Behavior at the edges

1. **It answers whether the one who asks has a role, and names the person.** It answers for a signed-in session at the dashboard and for an account on a platform. The work that follows runs as that person.
2. **For an account it gives one of three answers: the person, unknown or refused.** Unknown means that the account belongs to nobody. Refused means that the account belongs to a person without a role, or that Rome could not tell.
3. **It answers who may open an app: allowed, sign-in required, forbidden or guardian only.** Guardian only means that the app is not shared. Access knows an app by its id only.
4. **It refuses to remove the guardian, and to make a second guardian.**
5. **Inviting an email address makes the person it belongs to a member.** When the address belongs to nobody, a new person is made for it. Someone who already has a role keeps that role.
6. **Removing a member deletes the person.** The accounts of that person then belong to nobody.
7. **It signs in the guardian, members and visitors.** A verified email address alone lets nobody in: after Rome Cloud has verified the address, Access checks the role or the share again.
8. **On a hosted Rome, only the account that Rome Cloud names as the owner becomes the guardian.** Rome Cloud can vouch for any account that signs in, so a sign-in arriving proves nothing about who owns the Rome. Access makes the guardian, or gives a guardian without an account its account, only when Rome Cloud says that the account owns this Rome. Case: a member opens a Rome that has no guardian yet, and is refused. Why: threat T2 in [threats/sign-in.md](../threats/sign-in.md).
9. **A sign-in replaces the one the browser had.** Someone who is signed in can switch to another of their accounts: Rome Cloud asks which account, and Access signs that account in and ends the earlier sign-in. Until the new sign-in succeeds, the earlier one stays. Case: the guardian switches to an account that is a member, and the dashboard then shows what a member sees.
10. **A sign-in through a working invite link invites the email that signed in, and ends the link.** Both happen in one write, so a link cannot be used twice. The guardian is told who joined. A used, ended or expired link answers that it is gone, before any sign-in starts.

## What it uses

- **Identity.** Access uses it to learn which person an email address or an account belongs to, and to make and delete the person of a member. Access keeps a role by the id of a person, so it needs no record of accounts of its own.
- **Instance.** Access uses this Rome's identity toward Rome Cloud to sign people in through Rome Cloud, and to tell Rome Cloud which email addresses are invited. Rome Cloud verifies email addresses for every Rome, so one Rome keeps no passwords of members.

## Design decisions

### Chosen

- **A member has the same access as the guardian, apart from four things.** Billing, deleting this Rome, the guardian's own sign-in, and what belongs to the guardian as a person, such as their personal data and their devices, stay the guardian's. The guardian invites a member to share the work of this Rome, so a member can do that work without waiting for the guardian.
- **A request from outside is checked once, at the border.** Every way in from outside asks Access before anything runs, and nothing inside asks again. The answer holds for one request, one connection or one message.
- **A caller from inside Rome's own machine acts as the guardian without signing in.** An agent's shell, or a browser that an agent drives, already has full access to that machine, so a sign-in there would protect nothing.
- **People join through a link, not by an address typed in for them.** The guardian does not need to know which address the person signs in with, and Rome never has to learn whether an address has an account. See [Invite by a one-time link](../adrs/invite-by-one-time-link.md).
- **This Rome's own record decides every sign-in.** Rome Cloud keeps a copy of the invited addresses only to show someone which Romes they can open, so a late copy lets nobody in.

### Decided against

- **More roles, or a permission for each route.** The guardian would have to learn a model to answer one question: may this person use my Rome.
- **Approvals only by the guardian.** A member would then wait for the guardian on every action that an agent asks to run, and that is the work the guardian invited the member to share.
- **Keeping the person of a removed member.** A person kept without a role keeps their accounts. Inviting someone else with one of those accounts later would find the old person.

### Accepted limits

- **The older member callback does not check that a sign-in ends in the browser that started it.** It serves the dashboard's member button, the Open link of a Rome shared with you, the fallback when Rome Cloud cannot vouch for any account in one trip, invite links and shared apps. Accepted as threat T3 in [threats/sign-in.md](../threats/sign-in.md).

- **A forwarded invite link lets in whoever uses it first.** The guardian is told who joined and can remove them.

- **An open live connection is asked about once, when it opens.** A member who is removed while the dashboard is open keeps that connection until it closes.
