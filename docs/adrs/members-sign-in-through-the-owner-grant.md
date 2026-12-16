# Members sign in through the owner grant with `rome:any_account`

- **Status**: Accepted
- **Date**: 2026-12-15
- **Concept**: [Rome Cloud — Instance sign-in](../concepts/rome-cloud.md#instance-sign-in), [Access control](../design/access.md)

## Context

A member signs in with their Rome Cloud account, in a browser or in the native app. The browser already asks the owner grant (`/oauth2/authorize` and `/oauth2/token`) for `rome:any_account`. The native app still used the visitor grant (`/instance/authorize` and `/api/account/session`), which kept a second grant alive on Rome Cloud.

The earlier decision kept members off the owner grant because every instance build takes a code from that grant as the owner's, and an instance can be rolled back to such a build.

## Decision

The native app signs a member in through the owner grant too. It asks `POST /api/auth/cloud/native/start` with `{"role":"visitor"}`, gets a request for `openid rome:any_account` at the guardian's callback, and the instance redeems the code at `/oauth2/token`. The instance lets the member in only from its own allow-list and answers with the visitor session, never touching the seat.

## Why rollback stays safe

- Rome Cloud issues a code for an account that is not the owner only when the request carries `rome:any_account`, and redeems it only when the token request repeats that scope.
- Builds from before the scope never send it, at either leg. A rolled-back build ignores `role` and asks for `openid` alone, so it gets owner-only codes.
- A code that names any account never makes or links the seat without Rome Cloud's `rome_owner` claim.

## Alternatives

- **Keep the native app on the visitor grant.** Rejected because Rome Cloud would keep a second authorize and token surface only for that one caller, while the browser already reaches the same members through the owner grant.
- **One native request where the instance decides the role, as the browser does.** Rejected because the app already knows from Rome Cloud's instance list whether it signs in as the owner or a member, and an owner-only request must stay owner-only for builds that predate the scope.

## Consequences

Future diffs must keep the two facts above: a non-owner code only with the scope at both legs, and no seat change without `rome_owner`. The visitor grant is left only for installed app builds, and goes once its request count stays at zero ([rome-os/rome#3385](https://github.com/rome-os/rome/issues/3385) W10).
