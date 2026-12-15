---
status: agreed
---

# Access

## Purpose

Access lets the guardian decide who else may use their Rome, and lets Rome know each of those people wherever they show up.

## Story

Mei is the guardian of her shop's Rome. She makes an invite link and sends it to Lin, who opens it, signs in with his own email address, and is a member. Lin then approves on Slack's page that Rome may read which Slack account is his, so what he writes to Rome from Slack counts as his.

Mei also shares a price list app with anyone who has its link, and customers open it without being let into anything else. When Lin leaves the shop, Mei removes him, and his next request is refused, at the dashboard and on Slack.

## Core

[Member](member.md) and [Sign-in](sign-in.md) are the core: the guardian lets a person in, and that person proves who they are. [Person](person.md) carries who they are to the platforms they write from, and [Share](share.md) opens one app to people outside. Without those two, the core still works.

## Between concepts

[between-concepts.md](between-concepts.md) holds what must be true when concepts meet. The requirements that make this area what it is:

- Never: someone who was not let in uses this Rome.
- Always: the last decision counts at once.
