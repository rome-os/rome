# How to write a pattern

Read this before adding or changing a pattern in this folder.

## Words to know

- **Pattern**: the arrangement that solves one recurring task a reader has, such as signing in or confirming a delete. It combines several components and decides how they work together in that place. A component says how one part looks and behaves anywhere.
- **Token**: a named base value, such as a type role, a color, or a spacing step. Tokens offer a range of choices; a pattern makes the choice for its place.
- **Reference page**: the real page in the codebase that follows the pattern. It is the pattern's example.
- **Region**: one part of the arrangement, such as the title or the action row.

## What a pattern covers

**A pattern is cut by the problem it solves: one task a reader comes to do, and the limits on it.** Name it after that task, as the reader would say it, never after how the screen looks. Leave the product's name out: the same task recurs in other products and in other parts of this one.

> Prefer: "Sign in", what a reader who is not signed in wants.
> Over: "Centered card" or "Single-step screen", which name the answer instead of the problem, or "Get into Rome", which ties the task to one product.

**Two screens share a pattern when they share the reader's task and the limits on it, not when they look alike.** Test it by swapping: if one screen's arrangement serves the other's reader just as well, they share a pattern. `/login` and `/onboard` look different and share one, since both readers arrive signed out to take one step. A confirm card at `/callback` and one at `/install-app` look alike and do not, since only the second reader is inside the dashboard.

**How many screens share a problem says how much its pattern matters, not whether it is one.** Write the patterns that the most screens need first. A pattern lands together with its reference page, so the rule and a page that keeps it are read together.

**When the decisions fill with exceptions, the pattern covers two tasks.** Split it.

**A pattern fits on one screen.** A longer one is usually two patterns.

## The six parts

Write them in this order, under these headings.

### Use it when

One sentence on the reader's task. Then one sentence that starts "Not for", naming the closest pattern and when to take it instead, because the two closest patterns are the ones a writer confuses.

### Reference page

A link to the reference page and to its preview, if it has one. Never put a screenshot in the repo: the page is the example, and a screenshot of it goes stale.

### Regions

A table: region, component, and the choices this pattern makes for it (type role, width, alignment, spacing). Leave out what the component already decides, and link the component instead of repeating it.

When a region is itself another pattern, such as a confirm dialog inside a page, link that pattern.

### Decisions

Each decision is a bold sentence, then one real case, then at most one more sentence on why. The reason is what lets a writer handle a case the pattern does not name.

**Write the tempting wrong choice as a decision too.** A rule that only names the right choice does not stop the wrong one.

> Prefer: "**The title takes the Display role.** On /join it names the person who sent the invite. The title is the only heading on the screen, so it is the screen's one hero moment; Title and Section are for headings inside a page or a card."
> Over: "The title is 30px."

### Not there yet

The pages that should follow the pattern and do not yet, each with what differs. A writer then knows not to copy them. Remove a line when its page is fixed.

### Check

What shows that the reference page keeps the regions: a test, a preview, or both. Write "none yet" when there is none.
