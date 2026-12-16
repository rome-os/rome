# Sign in

## Use it when

The reader is not signed in and wants in, or is signed in and is asked to let a computer or a Rome act for their account. They arrive by a link or a redirect and have no sidebar to find their way. In Rome that covers signing in, joining by an invite, connecting this Rome to Rome Cloud, setting up the first account, and learning why one of these failed. In Rome Cloud it covers signing in, choosing among signed-in accounts, and approving a computer by its code.

Not for a consent screen that grants a Rome or an app access to the account and holds several parts, such as Rome Cloud's `/oauth2/authorize` with the account, a warning and a name field: it keeps its card, which groups those parts. Not for a step inside the dashboard, where the sidebar is present. A short decision there opens a dialog, and a longer one is a page in the shell ([layouts](../layouts.md)).

## Reference page

[`JoinPage`](../../../packages/web/src/pages/JoinPage.tsx) at `/join/:token`, built on [`AuthScreen`](../../../packages/web/src/components/auth-screen.tsx). It shows both states: the invite, and the dead link.

## Regions

| Region | Component | Choices |
|---|---|---|
| Frame | `AuthScreen` | `background` canvas, no sidebar. A 320px column, centered on both axes, text centered. |
| Mark | `RomeLogo` | 40px, above the title. |
| Title | `h1` | `text-display`, balanced wrap. 20px above, 32px below. |
| Description | `p` | Optional. `text-ui` in `muted-foreground`, 24px above the action. |
| Action | `AuthActionButton` | `md`, the full width of the column. One primary action. |
| Other ways | text button | Optional. `text-ui` in `muted-foreground`, 16px under the action. |
| Error | `AuthError` | `text-ui` in `destructive-fg`, 12px under the action it belongs to. |
| Foot | `LanguageSwitcher` | At the bottom of the screen, centered. |

## Decisions

**No card.** On `/join` the logo, title, and button stand on the canvas with nothing around them. The screen holds one action, so a box would frame nothing else, and a resting card with a shadow would break [the State Shadow Rule](../../../DESIGN.md#named-rules-2).

**The title takes the Display role.** On `/join` it names the person who sent the invite. The title is the only heading on the screen, so it is the screen's one hero moment. Title and Section are for headings inside a page or a card.

**The title says what this step is, or what went wrong.** On `/join` with a dead link, the title says the link is dead, and the description says to ask the inviter for a new one. The mark already says this is Rome, so the title never repeats a bare "Rome".

**One primary action, the full width of the column.** On `/connect` the only thing to press is "Connect to Rome Cloud". Another way to do the same step, such as "Use local password" on `/login`, is a quiet text button under it, never a second filled button.

**Equal ways in stand as a stack of outline buttons, none filled.** On Rome Cloud's `/login`, "Continue with Google", "Continue with Microsoft" and "Continue with Apple" share the column. Filling one would tell the reader that Rome prefers it, and Rome does not.

**An error is one sentence under the action it belongs to.** On `/login` a failed Rome Cloud sign-in reads "Sign-in failed. Please try again." under the button. It is written for the reader, never a raw code, so it follows [VOICE.md](../VOICE.md).

**Before the reader lets something act for them, the screen names their account and what is asking.** On Rome Cloud's `/device` the screen reads "Signed in as" with the email, and then the computer's name, above Approve and Deny. A browser often holds an old session, and approving with the wrong account binds the computer to someone else.

**While the step starts, the button keeps its color and shows a spinner.** On `/connect` it reads "Opening Rome Cloud…". A faded primary button reads as broken, not as working.

**The language picker sits at the foot.** The reader is not signed in yet, so Settings, where the language normally changes, is out of reach.

## Not there yet

- [`OnboardPage`](../../../packages/web/src/pages/OnboardPage.tsx) (`/onboard`): a card with a shadow on the `surface-muted` canvas, a "Rome" title beside the logo, no language picker.
- [`CallbackPage`](../../../packages/web/src/pages/CallbackPage.tsx) (`/callback`): a card with a shadow, the Title role, left-aligned, and a raw error code such as `access_denied`.
- Rome Cloud `/login` and `/device`: a card with a shadow under the site navigation, the error as an alert above the content, and the Title role for the title. [amantru/rome-cloud#450](https://github.com/amantru/rome-cloud/pull/450) moves them onto this pattern.

## Check

None yet. `AuthScreen` has no test of its own and no specimen in `/dev/layouts`.
