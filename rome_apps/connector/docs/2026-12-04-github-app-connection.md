# GitHub by repository, through Rome's GitHub App

GitHub has two connections. `github` is Rome's OAuth app: one sign-in reaches
every repository the guardian can reach, and the token never expires.
`github_app` is Rome's GitHub App: it reaches only the repositories where the
app is installed, with the permissions the app was registered with, and its user
access token lasts 8 hours. A Rome can have
accounts of both, and an account is connected by one of the two. The `github_app` connection is offered
by default; `SHOW_GITHUB_APP_OAUTH=false` turns it off for a Rome Cloud with no
GitHub App set up. Once it is offered, Settings → Connections shows both as one
GitHub card: the GitHub App's Connect first, or the connected one once one is,
and the other under "Advanced". With accounts of both there are two cards. A
connect card in a chat asked for `github` connects the GitHub App too, unless the
OAuth app is already connected and no GitHub App account needs reconnecting.

Rome Cloud brokers the user access token with GitHub's web application flow,
with `state` and PKCE, and renews it with the refresh token. Each refresh
returns a new refresh token and retires the old one, so Rome Cloud keeps one
grant per Rome.
([Generating a user access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app),
[Refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens))

Core writes the token to GitHub's one token file and logs `gh` in with it, as
for the OAuth app, again after every renewal. `gh`, `git` and
`connector_proxy` need no change.
([Authenticating on behalf of a user](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user))

Events come through the app's own webhook, not a repository webhook, so a
follow needs no admin access. [GitHub watch](../../../docs/architecture/github-watch.md)
says how Rome follows a repository and keeps the follow, and what it does while
GitHub is connected through the OAuth app. A person who loses access to a
repository stops receiving its events within a day.
([Validating webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries),
[Installations](https://docs.github.com/en/rest/apps/installations))

Switching an instance from the OAuth app to the GitHub App leaves any
repository webhook Rome registered before in place, and the GitHub App token
cannot delete it. Its deliveries reach the same mailbox, so routines and waits
on that repository see each event twice. Delete those webhooks in the
repository's settings on GitHub after switching. Switching back to the OAuth
app ends the app's watches within a day: follows come back as webhooks on
their own, but a subscription or a wait made through the app has to be made
again.

Not in this version: the app acting as its own bot (installation tokens), and
events for repositories through the OAuth app connection. The notifications
inbox (`GET /notifications`) answers only OAuth app tokens, so it does not work
while GitHub is connected by repository.
([Notifications](https://docs.github.com/en/rest/activity/notifications))

Tests use fake tokens and GitHub replies. No real GitHub App is used.
