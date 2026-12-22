# Binding an official app installation to a Rome

A Rome **official app** is one app that Rome Cloud runs for every Rome on one platform, such as Rome's Slack app or Rome's Discord bot. An **installation** is one install of an official app into one place on its platform, such as a Slack workspace or a Discord server. Rome Cloud **binds** each installation to the one Rome it answers. This note is the rule for that binding and its security argument: the parties, what each one proves, the attackers, and which step stops each attack.

## Property

**Rome Cloud binds installation I to Rome R only when a person who may install the app into that place, and whom R names as the one who pressed Connect, is R's owner in Rome Cloud's own record or confirmed on Rome Cloud's screen that R is the Rome they chose.**

That R names the person is R's claim. An honest R names only someone who may connect it. Against a hostile R, only the screen holds.

It splits into three claims, each proven by the party that can prove it:

| Claim | Proven by | How |
| --- | --- | --- |
| P1. The person may install the app into that place. | The platform | The platform's approve screen offers only the places where the person may install apps, and the platform issues a one-time code only after they approve. |
| P2. The person may connect R. | R | R checks the person's sign-in and role when they press Connect, and names them by their Rome Cloud account in the request for the link. |
| P3. The person chose R. | The person | R's owner chose R by pressing Connect in their own Rome. Anyone else presses Connect on Rome Cloud's screen, which names R and R's owner. |

## Parties

- **The person (X):** a browser signed in to the platform and to Rome Cloud.
- **R:** the Rome that asks for the link. A Rome can be hostile, because anyone can run one.
- **Rome Cloud:** the sign-in for every Rome, and the owner record of each Rome. It keeps a secret that only it knows and signs the OAuth `state` with it.
- **The platform:** Slack, Discord or a later one. It issues the code and, through Rome Cloud's Worker for that platform, the app's token for the installation.

## Flow

```mermaid
sequenceDiagram
  actor X as Person X (browser)
  participant R as Rome R
  participant C as Rome Cloud
  participant P as Platform
  X->>R: press Connect (signed in to R)
  R->>C: ask for the link, with R's own token, naming X's Rome Cloud account
  C-->>R: approve link, state = sign("for R, by X", 10 min)
  R-->>X: open the platform
  X->>P: pick the place, approve
  P-->>X: redirect to Rome Cloud with code and state
  X->>C: code and state (browser signed in to Rome Cloud)
  C->>C: check state signature and age, check browser is X
  alt X is R's owner in Rome Cloud's record
    C->>P: exchange code, bind I to R
  else anyone else
    C-->>X: screen "The place you just approved will talk to R, the Rome of alice@...?"
    X->>C: press Connect (POST from Rome Cloud's own page)
    C->>P: exchange code, bind I to R
  end
```

If the browser comes back signed out of Rome Cloud, Rome Cloud sends it to sign in and then back with the same code and `state`, so the person goes on where they left off.

## Attackers and what stops them

| Attacker | Attack | Stopped by |
| --- | --- | --- |
| A stranger with no part in the flow | Binds a place where they cannot install apps. | P1: the platform never offers that place. |
| A hostile Rome | Mints a link naming victim X and sends it to X, who may install apps in a place. | P3: X is not the owner of the hostile Rome, so Rome Cloud shows the screen, which names that Rome and its owner. |
| A hostile Rome | Names its own owner in the link so that the screen is skipped. | Rome Cloud requires the browser to be signed in as the account named in `state`, so the victim's browser fails the check. |
| A hostile Rome | Claims that X is its owner. | Rome Cloud reads the owner from its own record. What a Rome says never makes someone its owner. |
| A hostile Rome | Gives itself a trusted-looking name, so the screen misleads. | The screen names the owner by the email address in Rome Cloud's own record. The name a Rome gives itself is never shown alone. |
| Anyone | Edits the `state` to name another Rome or person. | The signature fails. Only Rome Cloud knows the secret. |
| Anyone | Reuses an old link or code. | The `state` expires after 10 minutes, and the platform accepts each code once. |
| A hostile hosted Rome | Plants a Rome Cloud sign-in cookie for its owner in X's browser (cookie tossing), so X comes back signed in as the owner and skips the screen. | Rome Cloud's sign-in cookie is `__Host-` prefixed and read only under that name, so a sibling subdomain cannot set it. |
| Another website, or a hostile hosted Rome | Makes X's browser press Connect on the screen. | Rome Cloud accepts the confirm only when the browser's `Origin` is Rome Cloud itself. The `SameSite=Lax` sign-in does not stop it, because hosted Romes are subdomains of the same site. |
| A hostile hosted Rome | Frames the screen in its own page and disguises the Connect button (clickjacking), so the confirm comes from Rome Cloud itself. | Rome Cloud serves the screen with `Content-Security-Policy: frame-ancestors 'none'`, so no other page can frame it. |
| Anyone | Steals the code on the way back. | The platform sends the code only to the redirect address registered for the app, which is Rome Cloud. |
| A removed member | Connects after the guardian removed them. | P2: R checks its own current record when they press Connect. Rome Cloud's copy of the member list is never used. A member removed after pressing Connect can still finish within the `state`'s 10 minutes (see Accepted risks). |

## Assumptions

- Only Rome Cloud knows the secret that signs `state`.
- The platform offers a place only to people who may install apps there, and accepts each code once.
- Rome Cloud's owner record of each Rome is correct.
- Nobody can sign another person's browser in to Rome Cloud as themselves, as with a login CSRF. Otherwise a hostile owner could send their own link to a victim, whose browser would come back signed in as that owner and skip the screen. The `__Host-` sign-in cookie covers the cookie-tossing form of this.
- R's own token proves that a request comes from R.
- Rome's Discord bot keeps Discord's "Requires OAuth2 Code Grant" setting on, so it joins a server only at the code exchange, and a person who cancels on the screen leaves no bot behind. The setting lives in Discord's developer portal, and no code checks it.

## Account links

A person also shows Rome which account on a platform is theirs: their Slack account, their Discord account, or their GitHub account, which the commits Rome's agent makes for them then name as author ([ADR](../adrs/commit-author-follows-who-asked.md)). The link follows the same rule with the account in place of the place: R names the person in its request, Rome Cloud signs a `state` that names R and the person for 10 minutes, only that person's browser finishes, and anyone but R's owner first confirms on Rome Cloud's screen which Rome gets the account. Rome Cloud then tells R which account the platform named, and nothing else.

A GitHub account link asks GitHub for no scope and shares the callback of the `github` connection's OAuth app. For someone who already authorized that app, GitHub gives the token the scopes they granted then. Rome Cloud reads the account, revokes that one token and stores nothing, never the person's whole authorization, so a GitHub connection they made through the same app keeps working. It signs what GitHub said for R alone and encrypts it with a key only Rome Cloud holds, then shows a page whose link carries it back to R: a redirect would be blocked by the confirm page's `form-action 'self'`. R reads it with its own token. Another Rome, or anyone who sees the link, learns nothing from it.

## Accepted risks

- **A person who presses Connect on the screen without reading it can give a place to a stranger's Rome.** The screen proves the person chose, not that they read.
- **A member removed after pressing Connect can still finish within the 10 minutes of `state`.** R checked them when they pressed it, and nothing checks again before the bind.
- **The screen does not name the place.** Rome Cloud learns which place was approved only when it exchanges the code, and it binds at that exchange so that it never holds a token for a place that answers no Rome. The person picked the place on the platform's screen a moment before.
- **A setup that one person started can be opened by another.** The link names the person who started it, so anyone else who opens it is refused and starts again.
