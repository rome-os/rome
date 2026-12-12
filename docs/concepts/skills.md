# Skills

Skills are instructional documents that teach [agents](agents.md) how to accomplish specific tasks. Unlike [actions](actions.md), skills do not execute code — they provide knowledge and step-by-step guidance that an agent reads as part of its prompt.

A skill is a markdown document with front matter declaring its name, its description (which carries any trigger phrases), and the tool subset the agent should use while following it. The body is a structured workflow — phases, validation checkpoints, examples — written for an LLM reader.

**Contracts:**

- Skill frontmatter declares a [local artifact name](apps.md#artifact-names-and-references). The name cannot contain `:`. Rome exposes the skill by its canonical `<app-id>:<local-name>` id.
- A qualified slash invocation uses the canonical id, such as `/coding:app_creation`. A bare slash name is accepted only through legacy compatibility.
- In Concierge, a slash invocation starts a task chat with the main agent, which reads and follows the skill.
- A skill is *loaded*, not *executed*: when a task matches its description, the agent loads the body into its context for that turn. A skill never runs code itself.
- Skills are owned by [apps](apps.md#rome-apps). Adding or modifying a skill takes effect on the next install of its owning app, and disabling an app removes its skills from the catalog.
- The skill catalog is a flat index, not a hierarchy: skills from any app are equally discoverable.
- No prompt carries a skill's body: an agent loads it on demand, so the catalog must stay cheap to traverse.
- An agent finds most skills only by search. The exception is the [custom skills](../domains/agents.md#skill): a core agent that does its own work reads their names and descriptions in its system prompt. It describes at most 40 and only names the rest.

**Not to be confused with:**

- **[Action](actions.md)** — an action executes code. A skill is instructions an agent follows.
- **[Memory](data.md#memory)** — memory is knowledge about the guardian and their world. A skill is task know-how, shipped by an app.
