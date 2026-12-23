# The author of an agent's commit is the person who asked for it

- **Status**: Accepted
- **Date**: 2026-12-20
- **Concept**: [Identity](../design/identity.md), [Access](../design/access.md), [Connections](../design/connections.md)

## Context

A Rome has one GitHub connection, the guardian's, and every chat's shell commits with one git identity, which the connection fills in from the guardian's GitHub account. On a Rome with a team, the commits the agent makes for a member name the guardian as their author, and the member gets no credit for work they asked for. A member cannot connect their own GitHub to the guardian's Rome, and that would replace the guardian's connection anyway: a Rome holds one GitHub connection.

Git itself checks nothing about an author. GitHub credits a commit to the account whose address the author or a `Co-authored-by` line names, and its noreply address `<id>+<login>@users.noreply.github.com` names an account without showing a real email. Anyone can write any address there, so Rome must know which account is a member's before it names them.

## Decision

The commits of a turn name, as their author, the person the turn acts for. A member is named only once they showed their GitHub account on GitHub's own page, which Identity records as theirs. Rome is the committer of those commits. The guardian, and work no person started, keep this Rome's own git identity. A routine acts for the person who made it, so it names them as any of their turns would. Anyone else is Rome: a member who showed no GitHub account or said no, a community account, and a turn that holds several people's inputs, also when it continues after a restart, a usage limit or a provider's failure. Pushing and opening a pull request still use the Rome's one GitHub connection, and the pull request says who asked.

How it works:

- **Showing a GitHub account is not a connection.** Rome Cloud asks GitHub for no scope, reads who the account is, revokes that one token and stores nothing. For someone who already authorized the same GitHub app, such as through a GitHub connection, GitHub gives that token the scopes they granted then; it never leaves Rome Cloud. Rome gets no access to GitHub through it. It follows the rules of the [official apps' account links](../design/official-app-installations.md): a signed state names the instance and the person, only that person's browser finishes, and anyone but the Rome's owner first confirms which Rome gets the account. It never uses `/api/oauth/*`, which would replace the guardian's connection and sign the browser in as the guardian.
- **Showing it is agreeing.** The panel on Settings → Team that shows the account says what it is for. A member is in one of four states: never chose, took their account away, linked, or said never. Taking the account away is not saying never: Rome asks nothing then, and asks again before their next commit. Never is a switch under the panel, which the member can turn back off. Linking clears both. Before removing an account and saying never were told apart, removing one was recorded as never, so those members stay at never until they turn the switch off.
- **Each chat has its own git config.** Every chat's shell reads its own global config (`GIT_CONFIG_GLOBAL`), which includes the user's own config and, last, an author file. Before the model hears a turn, Rome writes the author file for whoever the turn acts for, and again when another person's input joins the turn. Git reads its config again for every command, so this holds for every model and every tool that runs git.
- **An exact fork for another person has its own author.** It runs beside its source's turns and acts for whoever asked for it. On a Rome with no members, a fork whose source's config already names its person shares that config, since Codex runs a fork on the source's cached thread only when their environments match. Otherwise its shell reads its own config: a copy of the source's, whose author file is the fork's own and names the fork's person, never the source's.
- **A turn whose author cannot be written does not run.** The author file would still name the last turn's person, or be missing and leave the Rome's own identity, so the turn fails before the model hears it, and a turn that another person joins stops before their input reaches the model, which waits for a turn of its own.
- **The agent says who asked.** `commit_credit` tells the agent whose name the turn's commits carry. In a pull request it writes "Requested by @login through Rome." and assigns the member, who never becomes its reviewer. For a member who shows no account it writes their display name, never a login email. When the name or choice is unknown or the member said no, it writes only "Requested through Rome." For several people it lists only the known senders who did not say no. When none remain it writes only "Requested through Rome." When a member's work would be committed without their name and they never said never, the agent asks them. In the dashboard it asks before it commits, once in each chat, with a card that `ask_commit_credit` shows and the turn waits on; for a member who took their account away the card says so and offers to link it again: Link GitHub opens the page Settings → Team opens, and when the member comes back from it Rome answers the card for them, so the agent goes on and the commits carry their name (from a phone app or the Mac app, whose links open in a browser with no Rome session, it opens Settings → Team there instead, and a link made there answers the card the same way; work the member stopped or marked done stays stopped); pressing Link GitHub once linked answers it, as when a restart lost the wait. Not this time commits as Rome, and the card asks again in their next chat. Never commits as Rome and records never. A run no one can answer, such as a scheduled one, commits as Rome without asking. Elsewhere the agent tells them once: the link in a chat that is theirs alone, and only the words "Settings → Team" in a chat others read.

## Alternatives

- **Rome as author, the member as co-author.** GitHub credits both, but many CLA checks read only the author, and the member is the one who asked for the work.
- **A member's own GitHub connection that pushes and opens pull requests as them.** It is what Cursor and Devin do, and it gives the strongest credit. It needs a connection per person on one Rome, which [the Rome's connections being shared](a-concierge-for-each-person.md) rules out, and Rome Cloud would have to let someone other than the owner connect GitHub to another person's Rome. Left for later.
- **The GitHub account kept on the member's Rome Cloud account, so it follows them to every Rome.** One click fewer on a second Rome, but Rome Cloud would keep a GitHub identity for people who never connected GitHub, and most members are on one Rome. Each Rome asks once instead.
- **A member types their GitHub username or email.** Anyone could name the guardian or another member, and the commit would land in that person's contributions with Rome's name on it. Identity records only an account the person showed.
- **Setting the author in each provider's environment, such as `GIT_AUTHOR_NAME`.** A model's shell keeps the environment it started with across turns, so a chat whose turns come from different people would name the wrong one.
- **Asking the model to pass `--author`.** The model can forget it, and a member's name would then fall to the guardian.

## Consequences

A member's work carries their name in Git history and on GitHub, and the guardian's account stops collecting credit for work they did not ask for. A pull request still shows the guardian as the person who opened it, because the Rome's one connection opens it.

Rome sets no git hooks: the `Co-Authored-By: Rome OS` line stays the model's to write, as each provider asks it to. `git config --global` in a chat's shell writes to that chat's config, so it reaches no other chat. `git config --global --get` reads that file alone, so it shows the identity only with `--includes`. A commit made with `--author` keeps that author. Each chat keeps a small folder under the profile until no turn runs in it for 30 days.

Future diffs must respect:

- A member's name goes on a commit only from an account Identity records as theirs, never from what anyone typed.
- Showing a GitHub account gives Rome no access to GitHub and leaves no token anywhere.
- Rome never names one person as the author of a turn that acts for another, or for several people.
- The guardian's own turns keep the identity the guardian set.
