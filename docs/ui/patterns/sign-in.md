# Sign in

## Use it when

The reader is not signed in and wants in, or is signed in and is asked to let a computer or a Rome act for their account. They arrive by a link or a redirect and have no sidebar to find their way. In Rome that covers signing in, joining by an invite, connecting this Rome to Rome Cloud, setting up the first account, and learning why one of these failed. In Rome Cloud it covers signing in, choosing among signed-in accounts, approving a computer by its code, and letting a Rome or an app use the account.

Not for a step inside the dashboard, where the sidebar is present. A short decision there opens a dialog, and a longer one is a page in the shell ([layouts](../layouts.md)).

## Reference page

[`JoinPage`](../../../packages/web/src/pages/JoinPage.tsx) at `/join/:token`, built on [`AuthScreen`](../../../packages/web/src/components/auth-screen.tsx). It shows both states: the invite, and the dead link.

## Regions

| Region | Component | Choices |
|---|---|---|
| Frame | `AuthScreen` | `background` canvas, no sidebar. The card is centered on both axes. |
| Card | `AuthScreen` | `surface` fill, `border`, `rounded-12`, no shadow. At most 416px wide, 24px padding, 32px from `sm` up. Everything below sits inside it, left-aligned. |
| Mark | `RomeLogo` | 32px, at the top left of the card. |
| Title | `h1` | `text-display`, balanced wrap, 24px under the mark. |
| Description | `p` | Optional. `text-ui` in `muted-foreground`, 8px under the title. |
| Content | children | 24px under the title or description: the action, a form, or the account and what is asking. |
| Action | `AuthActionButton` | `md`, the full width of the card. One primary action. |
| Other ways | text button | Optional. `text-ui` in `muted-foreground`, left-aligned, 16px under the action. |
| Error | `AuthError` | `text-ui` in `destructive-fg`, 12px under the action it belongs to. |
| Foot | `LanguageSwitcher` | At the bottom of the screen, centered, outside the card. |

## Decisions

**One card holds the whole step.** On Rome Cloud's `/oauth2/authorize` the account, the warning about the address, the name field and Connect sit in one card, so the reader sees what they are agreeing to as one unit. Every sign-in screen takes the same card, even with one button, so the reader meets one shape each time they come to the door. In Rome the card has a border and no shadow, by [the State Shadow Rule](../../../DESIGN.md#named-rules-2).

**The mark and the title start at the left edge of the card.** On `/join` the logo, the inviter's name and the button line up on one edge. A form, a warning or an account row reads from the left, so a centered title above them would break the line the eye follows.

**The title takes the Display role.** On `/join` it names the person who sent the invite. The title is the only heading on the screen, so it is the screen's one hero moment. Title and Section are for headings inside a page or a card.

**The title says what this step is, or what went wrong.** On `/join` with a dead link, the title says the link is dead, and the description says to ask the inviter for a new one. The mark already says this is Rome, so the title never repeats a bare "Rome".

**One primary action, the full width of the card.** On `/connect` the only thing to press is "Connect to Rome Cloud". Another way to do the same step, such as "Use local password" on `/login`, is a quiet text button under it, never a second filled button.

**Equal ways in stand as a stack of outline buttons, none filled.** On Rome Cloud's `/login`, "Continue with Google", "Continue with Microsoft" and "Continue with Apple" share the card. Filling one would tell the reader that Rome prefers it, and Rome does not.

**An error is one sentence under the action it belongs to.** On `/login` a failed Rome Cloud sign-in reads "Sign-in failed. Please try again." under the button. It is written for the reader, never a raw code, so it follows [VOICE.md](../VOICE.md).

**Before the reader lets something act for them, the screen names their account and what is asking.** On Rome Cloud's `/device` the screen reads "Signed in as" with the email, and then the computer's name, above Approve and Deny. A browser often holds an old session, and approving with the wrong account binds the computer to someone else.

**While the step starts, the button keeps its color and shows a spinner.** On `/connect` it reads "Opening Rome Cloud…". A faded primary button reads as broken, not as working.

**The language picker sits at the foot.** The reader is not signed in yet, so Settings, where the language normally changes, is out of reach.

## Not there yet

- Rome's `/login`, `/join`, `/connect`, `/onboard` and `/callback`: today `/login`, `/join` and `/connect` stand on the canvas with no card and a centered title, while `/onboard` and `/callback` use shadowed cards with small titles and `/callback` shows a raw error code. [#3443](https://github.com/rome-os/rome/pull/3443) moves all five onto this pattern.
- Rome Cloud's `/login` and `/device`: a card under the site navigation with the Title role for the title. [amantru/rome-cloud#450](https://github.com/amantru/rome-cloud/pull/450) moves them onto this pattern, with the consent screen's card.

## Check

None yet. `AuthScreen` has no test of its own and no specimen in `/dev/layouts`.
