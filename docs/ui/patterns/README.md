# Patterns

A pattern is the arrangement that serves one recurring situation: what a reader wants at that moment and what limits them, such as signing in or confirming a delete. [DESIGN.md](../../../DESIGN.md) and the token docs give the choices: type roles, colors, spacing. A component says how one part looks anywhere. A pattern decides how the parts go together in one place, so that a page that keeps every token rule also looks right as a whole.

Each pattern is one file, written by [writing-guide.md](writing-guide.md), and points at a real page that follows it.

[`layouts.md`](../layouts.md) holds the page layouts a routed page inside the dashboard picks from (List, Form). They are patterns too, for pages in the shell.

## Choosing a pattern

Ask what situation the reader is in, never how the content looks.

- The reader is not signed in and wants in, or approves a computer or an app for their account: [Sign in](sign-in.md).
- The reader scans a collection inside the dashboard to find one item: [List](../layouts.md#list).
- The reader changes settings one at a time and sees each change take: [Form](../layouts.md#form).
