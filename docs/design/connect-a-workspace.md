# Connecting a workspace of Rome's own app

Rome's own app is one app that Rome Cloud runs for every Rome, such as Rome's Slack app. Rome Cloud holds which Rome each workspace answers. This note is the security argument for how a workspace comes to answer a Rome: the parties, what each one proves, the attackers, and which step stops each attack. The rule itself is in [Connections](connections.md#chosen).

## Property

**Rome Cloud binds workspace W to Rome R only when a person who may add apps to W pressed Connect in R, or confirmed on Rome Cloud's screen that R is the Rome they chose.**

It splits into three claims, each proven by the party that can prove it:

| Claim | Proven by | How |
| --- | --- | --- |
| P1. The person may add apps to W. | Slack | Slack's approve screen offers only the workspaces where the person may add apps, and Slack issues a one-time code only after they approve. |
| P2. The person may connect R. | R | R checks the person's sign-in and role when they press Connect, and names them by their Rome Cloud account in the request for the link. |
| P3. The person chose R. | The person | R's guardian chose R by pressing Connect in their own Rome. Anyone else presses Connect on Rome Cloud's screen, which names R and R's guardian. |

## Parties

- **The person (X):** a browser signed in to Slack and to Rome Cloud.
- **R:** the Rome that asks for the link. A Rome can be hostile, because anyone can run one.
- **Rome Cloud:** the sign-in for every Rome, and the owner record of each Rome. It keeps a secret that only it knows and signs the OAuth `state` with it.
- **Slack:** issues the code and, through the Worker, the bot token.

## Flow

```mermaid
sequenceDiagram
  actor X as Person X (browser)
  participant R as Rome R
  participant C as Rome Cloud
  participant S as Slack
  X->>R: press Connect (signed in to R)
  R->>C: ask for the link, with R's own token, naming X's Rome Cloud account
  C-->>R: Slack link, state = sign("for R, by X", 10 min)
  R-->>X: open Slack
  X->>S: pick W, approve
  S-->>X: redirect to Rome Cloud with code and state
  X->>C: code and state (browser signed in to Rome Cloud)
  C->>C: check state signature and age, check browser is X
  alt X is R's owner in Rome Cloud's record
    C->>S: exchange code, bind W to R
  else anyone else
    C-->>X: screen "Connect the workspace you approved to R (guardian: alice@...)?"
    X->>C: press Connect (POST from Rome Cloud's own page)
    C->>S: exchange code, bind W to R
  end
```

## Attackers and what stops them

| Attacker | Attack | Stopped by |
| --- | --- | --- |
| A stranger with no part in the flow | Binds a workspace they cannot add apps to. | P1: Slack never offers that workspace. |
| A hostile Rome | Mints a link naming victim X and sends it to X, an admin of W. | P3: X is not the owner of the hostile Rome, so Rome Cloud shows the screen, which names that Rome and its guardian. |
| A hostile Rome | Names its own guardian in the link so that the screen is skipped. | Rome Cloud requires the browser to be signed in as the account named in `state`, so the victim's browser fails the check. |
| A hostile Rome | Claims that X is its owner. | Rome Cloud reads the owner from its own record. What a Rome says never makes someone its guardian. |
| Anyone | Edits the `state` to name another Rome or person. | The signature fails. Only Rome Cloud knows the secret. |
| Anyone | Reuses an old link or code. | The `state` expires after 10 minutes, and Slack accepts each code once. |
| Another website | Makes X's browser press Connect on the screen. | The confirm is a POST that Rome Cloud accepts only from its own page. The Rome Cloud sign-in is `SameSite=Lax`, so a cross-site POST arrives without it. |
| Anyone | Steals the code on the way back. | Slack sends the code only to the redirect address registered for Rome's app, which is Rome Cloud. |
| A removed member | Connects after the guardian removed them. | P2: R checks its own current record when they press Connect. Rome Cloud's copy of the member list is never used. |

## Assumptions

- Only Rome Cloud knows the secret that signs `state`.
- Slack offers a workspace only to people who may add apps to it, and accepts each code once.
- Rome Cloud's owner record of each Rome is correct.
- R's own token proves that a request comes from R.

## Accepted risks

- **A person who presses Connect on the screen without reading it can give their workspace to a stranger's Rome.** The screen proves the person chose, not that they read.
- **The screen cannot name the workspace.** Rome Cloud learns which workspace was approved only when it exchanges the code, and the exchange is the bind. The person picked the workspace on Slack's screen a moment before.
- **A setup that one person started can be opened by another.** The link names the person who started it, so anyone else who opens it is refused and starts again.
