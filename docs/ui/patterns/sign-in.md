# Sign in

## Use it when

The reader is not signed in and wants in, or is signed in and is asked to let a computer or a Rome act for their account. They arrive by a link or a redirect and have no sidebar to find their way. In Rome that covers signing in, joining by an invite, connecting this Rome to Rome Cloud, setting up the first account, and learning why one of these failed. In Rome Cloud it covers signing in, choosing among signed-in accounts, approving a computer by its code, and letting a Rome or an app use the account.

Not for a step inside the dashboard, where the sidebar is present. A short decision there opens a dialog, and a longer one is a page in the shell ([layouts](../layouts.md)).

## Reference page

[`JoinPage`](../../../packages/web/src/pages/JoinPage.tsx) at `/join/:token`, built on [`AuthScreen`](../../../packages/web/src/components/auth-screen.tsx). It shows both states: the invite, and the dead link.

## Regions

The table gives Rome's `AuthScreen`. Rome Cloud's frame differs where a decision below says so: a wide column for approvals, two buttons for a yes-or-no decision, and a theme toggle at the foot in place of the language picker until Cloud is translated.

| Region | Component | Choices |
|---|---|---|
| Frame | `AuthScreen` | `app-canvas` ground, no sidebar, no card. One column that fills the width up to 320px, with 16px gutters, centered across and starting 96px from the top, so an error that appears moves nothing above it. |
| Mark | `RomeLogo` | 40px, centered above the title. |
| Title | `h1` | `text-display`, centered, balanced wrap. 20px under the mark, 32px above the content. |
| Content | children | The action, a form, or the account and what is asking. |
| Form | `Field`, `Input` | Optional. Labels and fields start at the left edge; each field is the button's height and corner (`--control-h-lg`, `--control-r-lg`), as on [`LoginPage`](../../../packages/web/src/pages/LoginPage.tsx), so the form and its action read as one block. 16px between fields and before the action. |
| Action | `AuthActionButton` | `lg`, the full width of the column. One primary action. |
| Other ways | text button | Optional. `text-ui` in `primary-text`, centered, underline on hover, under the action. |
| Body | `p` | Optional. `text-ui` in `muted-foreground`, centered, as the lead under the title. |
| Error | `FieldError`, `AuthError` or a `p role="alert"` | `text-aux` in `destructive-fg`, the same for every error, next to what failed: an error about a field is a `FieldError` under that field from the left edge; a failed action is an `AuthError` 8px under its button, centered; when the whole page is the failure and a reason follows the title, as on `/callback`, that reason is a `p role="alert"` centered right under the title, with no extra margin, before any way back. When the title already says what failed, as on `/join` with a dead link, the line under it is a description in the usual style, not an error. |
| Foot | `LanguageSwitcher` | At the bottom of the screen, centered. |

## Decisions

**No card, on the bright ground.** On `/join` the mark, the title and the button stand on `app-canvas` with nothing around them, as on the sign-in pages of Linear, Vercel and GitHub. A card around one button frames nothing, and the bright ground keeps small muted text easy to read.

**Everything is centered except a form, whose labels and fields start at the left edge.** On `/callback` the title "Sign-in failed" and the error under it are both centered, like the title block. A field starts left because its label and its error line up with the box the reader types into.

**A screen with an account row, a warning and fields is wider and left-aligned throughout.** Rome Cloud's `/oauth2/authorize` and `/device`, once amantru/rome-cloud#450 lands, use a column up to 448px wide with the mark and title at its left. Centering the title over a left-aligned form would put two alignments on one screen.

**The title takes the Display role.** On `/join` it names the person who sent the invite. The title is the only heading on the screen, so it is the screen's one hero moment. Title and Section are for headings inside a page or a card.

**The title says what this step is, or what went wrong.** On `/join` with a dead link, the title says the link is dead, and the description says to ask the inviter for a new one. The mark already says this is Rome, so the title never repeats a bare "Rome".

**One primary action, the full width of the column.** On `/connect` the only thing to press is "Connect to Rome Cloud". Another way to do the same step, such as "Use local password" on `/login`, is a text button under it in `primary-text`, so it reads as something to press, never a second filled button.

**Equal ways in stand as a stack of outline buttons, none filled.** On Rome Cloud's `/login`, "Continue with Google", "Continue with Microsoft" and "Continue with Apple" share the column, each with a border and the same fill as the page. Filling one would tell the reader that Rome prefers it, and Rome does not.

**An error sits next to what failed, with a way to recover when there is one.** On `/login` a refused password reads "Wrong username or password." under the password field, which turns red; a lockout or a lost connection is not about the password, so it sits under the button and the field stays as typed; a Rome Cloud sign-in that cannot start reads "Could not start sign-in. Please try again." centered right under its button; on `/callback` the reason sits centered under "Sign-in failed". When a failed sign-in returns to Rome Cloud's `/login` with remembered accounts, the error sits above the first account, since the list can push anything under it off a short screen. Every error has one size and one red, the field error's, so a grey line never reads as a failure and a red one always does. An error far from its cause reads as part of the page, not as an answer to what the reader just did. It is written for the reader, never a raw code, so it follows [VOICE.md](../VOICE.md).

**Before the reader lets something act for them, the screen names their account and what is asking.** On Rome Cloud's `/device` an account row shows the email with "Switch account" as a link, and then the computer's name, above Approve and Deny. A browser often holds an old session, and approving with the wrong account binds the computer to someone else.

**While the step starts, the button keeps its color and shows a spinner.** On `/connect` it reads "Opening Rome Cloud…". A faded primary button reads as broken, not as working.

**A yes-or-no decision puts its two buttons side by side, the refusal first in outline.** On Rome Cloud's `/device`, Deny and Approve computer share one row, so neither answer hides below the other.

**The language picker sits at the foot.** The reader is not signed in yet, so Settings, where the language normally changes, is out of reach.

## Not there yet

- Rome Cloud's `/login`, `/oauth2/authorize` and `/device`: shadowed cards under the site navigation. [amantru/rome-cloud#450](https://github.com/amantru/rome-cloud/pull/450) moves them onto this pattern.
- Rome Cloud's `/device` and `/login?mode=review`: while a request is out, Review request, Deny, Approve computer and the review form's "Signing in…" button are disabled with no spinner, and Rome Cloud's `Button` fades a disabled button to half opacity. #450 leaves this as it is.

## Check

- [`JoinPage.test.tsx`](../../../packages/web/src/pages/JoinPage.test.tsx) checks the reference page's two states: the inviter's title with its sign-in action, and the dead-link title with no action.
- AUTH-02 in [`auth-shell.yaml`](../../../tests/midscene/cases/auth-shell.yaml) checks the mark, the title, the language picker at the foot and the error under the password field on `/dev/login`, a preview that renders the real `LoginPage` with a seeded local sign-in. It does not cover the gated `/login` route or the Rome Cloud flow.

Neither checks spacing or layout. `AuthScreen` has no test of its own and no specimen in `/dev/layouts`.
