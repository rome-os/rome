---
status: agreed
---

# Person

## Purpose

Rome knows who is behind an account on an outside platform, so that someone who writes from Slack or Telegram is the same person everywhere.

## State

- Rome knows a person by a name and a picture.
- An account is one identity on one platform, such as a Telegram account, a Slack account or an email address.
- An account belongs to one person or to nobody, and a person can have many accounts.
- A person has at most one account code waiting. It works once and for a short time.

## Actions

- **Show an account code.** Rome shows a person a new code, and it replaces the person's earlier one.
- **Send the code from an account.** The account then belongs to the person the code was shown to. The first try uses the code up, also when it is refused, and an account that belongs to someone else is refused.
- **Approve on the platform's page.** On Rome's own Slack app or Discord bot, or on GitHub, a person approves on the platform's page that Rome may read which account is theirs. The account that the platform names then belongs to them. A member's GitHub account is the author of the commits Rome's agent makes for them ([ADR](../../adrs/commit-author-follows-who-asked.md)); showing it gives Rome no access to GitHub.

## Story

Lin wants to talk to Rome from Telegram. Rome shows him a code, he sends it to Rome's Telegram bot, and that Telegram account is his. A stranger with Lin's name and picture writes to the same bot, and that account still belongs to nobody.
