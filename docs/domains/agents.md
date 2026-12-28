# Agents

What an agent is and how it runs. This context exists in the code and the docs already and is reused as it stands.

## Agent

A named Rome agent, such as main, sales or support. Its definition, model selection and capabilities are in [`concepts/agents.md`](../concepts/agents.md). Nothing in the domain language changes what an agent is.

- In a chat, an agent is a participant ([Chats](chats.md#agent)). It speaks through its own account or answers on the guardian's behalf. When it wakes, what it reads and where it speaks is in [Participation](participation.md).
- How an agent remembers what it observes in a chat or its threads is its own decision. Chats describes participants and messages and says nothing about memory.
- An agent's name is the apps context's [artifact name](../concepts/apps.md#artifact-names-and-references): its canonical id, local name, aliases and legacy names. The agent context uses the name and does not define it.
- In code an installed agent is `Agent`, and the agents Rome can run are the `AgentCatalog` port, both in [`packages/core/src/agent/domain/agent-definition.ts`](../../packages/core/src/agent/domain/agent-definition.ts). An agent's owner there means only core, or the app that installed it.

## Agent definition

What an agent declares about itself in its file, in core or in an app. The fields are in [`concepts/agents.md`](../concepts/agents.md). Rome reads a definition and never stores or edits it. A session keeps the definition it opened with, which is why an agent's [policy](#agent-policy) is the same for every session of it.

- In code it is `AgentDefinition` in [`packages/core/src/agent/domain/agent-definition.ts`](../../packages/core/src/agent/domain/agent-definition.ts). The Apps context's `AgentLoader` in [`packages/core/src/app-host/agent-loader.ts`](../../packages/core/src/app-host/agent-loader.ts) reads the files when apps change and fills the `AgentCatalog` port.
- One trait comes from Rome, not the file: whether a chat's saved model outranks the session's [model pin](../concepts/sessions.md#model-pin) on a cold resume (`savedSelectionOutranksPin`). Rome names the agents that have it when it loads the catalog, and the rule that reads it is `restoresSavedSelection`. The agent context never names a particular agent.

## Agent policy

How a chat treats one agent's turns: whether the agent's text reaches the chat, whether the chat's first message names the chat, and whether its system prompt carries memory. The fields and their defaults are in [`concepts/agents.md`](../concepts/agents.md#agent-policy).

- The agent declares it in the `policy:` block of its definition. Nothing stores it, and every session of an agent has the same policy.
- In code it is `AgentPolicy` in [`packages/core/src/agent/domain/agent-policy.ts`](../../packages/core/src/agent/domain/agent-policy.ts).

## Skill

Know-how an agent reads and follows. An agent has the skills its installed apps offer, and a slash command invokes one for a turn. What a skill is, is in [`concepts/skills.md`](../concepts/skills.md).

- In code, `Skill` and the `SkillCatalog` port are in [`packages/core/src/agent/domain/skill.ts`](../../packages/core/src/agent/domain/skill.ts). The Apps context's `SkillLoader` in [`packages/core/src/app-host/skill-loader.ts`](../../packages/core/src/app-host/skill-loader.ts) fills it from the installed apps.

## Rome tools

The tools Rome serves the model during a turn, in four groups: actions, subagents, skills, and the group that asks the person. The agent context builds the groups, and a provider mounts each group as one server. Three of their sources lie outside the agent context: the actions an agent may call, the scheduling of a deferred wake, and the session tools. Each is asked for the turn that calls it.

- How an agent finds actions and skills, what a call on an action hands back, and what `ask_question` and `defer` accept are rules in [`packages/core/src/agent/domain/`](../../packages/core/src/agent/domain/).
- In code, the three sources are the ports `AgentActions`, `DeferTool` and `SessionTools`, each taking the turn's `TurnFacts`. Rome's adapters for them are in [`packages/core/src/core/rome-tool-ports.ts`](../../packages/core/src/core/rome-tool-ports.ts).

## Session tools

The tools a session carries beyond the ones every session of its agent has, such as the Concierge's tools, `propose_routine` where the widget drawing is card, unless the agent [delegates its work](../concepts/agents.md#agent-policy), and `connect_service`, which shows the connect card for an account Rome connects itself or for a capability a device reported. The Concierge's own `connect_service` also connects the connector's toolkits, with the card its chat draws for the services it follows.

- A fork's session tools are its source's: the model is offered the same tools in the fork as in the source. The fork runs the ones it can run on its own, and refuses the others as unavailable in a forked turn. Until a session's tools are stored, the open session carries the tools its source last opened with. The rule is `forkSessionTools` in [`packages/core/src/agent/domain/session-tools.ts`](../../packages/core/src/agent/domain/session-tools.ts).

- Concierge's session tools may hand an attributed input to a private task through the host's turn-bound input path. The [actor contract](../concepts/actions.md#actor) defines its scope and cancellation. This path grants neither an action outside the receiving agent's catalog nor an approval.

## Turn middleware

What an installed app puts around producing a turn's reply. A middleware may rewrite the turn's prompt, answer the turn itself, or let the model answer. The model's reply is innermost and runs only when every middleware continues. Apps declare it as a `turn-middleware` hook, and an agent whose turns always come from one is code-backed.

- In code, the `TurnMiddleware` port is in [`packages/core/src/agent/domain/turn-middleware.ts`](../../packages/core/src/agent/domain/turn-middleware.ts), and the Apps context's `AppTurnMiddleware` in [`packages/core/src/app-host/app-turn-middleware.ts`](../../packages/core/src/app-host/app-turn-middleware.ts) runs the apps' hooks behind it.

## Subagent

An agent that another agent's turn hands work to. The session that runs it has that turn as its parent.

- An agent names its subagents in its definition. When one is not installed, a core agent loads without it, because a core agent's subagents come from apps that may be reinstalling or disabled.
- An app's agent that names a subagent that is not installed fails to load, and its app reports the failure.
- A subagent that fails to load for its own reasons does not fail the agent that names it in the same load. That agent fails later, when a session opens it. The rule is `resolveSubagents` in [`packages/core/src/agent/domain/agent-definition.ts`](../../packages/core/src/agent/domain/agent-definition.ts).
- In code, the `Subagents` port is in [`packages/core/src/agent/domain/subagent.ts`](../../packages/core/src/agent/domain/subagent.ts).

## Subagent call

One call a turn makes to a subagent. The subagent's session has that turn as its parent.

- One turn of the subagent's session answers the call. The session is a fresh one, or one that the same parent started before for the same subagent in the same project. Any other resume is refused.
- The call ends completed with an output, failed with an error, or cancelled. The output is the turn's structured output when it has one, and its result text when not. A turn that ended interrupted is cancelled.
- Cancelling the calling turn cancels its open calls.
- A call is held by the calling session, its turn and the tool use that made it, so one tool use holds at most one call. The subagent's session is listed under the chat the calling turn records in.
- In code, the rules for the request, a resume and the outcome are in [`packages/core/src/agent/domain/subagent.ts`](../../packages/core/src/agent/domain/subagent.ts).

## System prompt

What the model reads before the conversation. It is built when the agent's session opens, and kept across reopens and forks of the model's session.

- An app's agent gets exactly the prompt it declares. A core agent gets its declared prompt, the charter, its identity and what Rome tells every core agent, with memory and project summaries when its [agent policy](#agent-policy) loads them.
- In code, the rules are in [`packages/core/src/agent/domain/system-prompt.ts`](../../packages/core/src/agent/domain/system-prompt.ts).
- One exception covers every agent, an app's included: the model is asked to credit Rome OS in the commits and pull requests it makes. On Claude, the Claude Agent SDK's `attribution` setting, passed to every session, supplies the lines. On Codex, which has no such setting, the provider appends a `<rome_attribution>` block to the thread's instructions. The two lines are in [`packages/core/src/agent/infrastructure/model/attribution.ts`](../../packages/core/src/agent/infrastructure/model/attribution.ts).

## Prompt

The words a turn was asked, plus what Rome adds about where the turn stands: where the chat is, what the guardian has open, the device folder and what the agent has not seen.

- What Rome adds can change from turn to turn, so it stays in the prompt and never in the system prompt.
- In code, the blocks Rome adds are in [`packages/core/src/agent/domain/prompt.ts`](../../packages/core/src/agent/domain/prompt.ts).
- A turn shows the last 20 messages the agent has not seen and counts the rest. In code, that rule is `catchUpPrompt` in [`packages/core/src/agent/domain/catch-up.ts`](../../packages/core/src/agent/domain/catch-up.ts), and the messages reach it through the `PromptFacts` port.

## Model provider account

Whose subscription an agent's turns run under: the guardian's Codex (ChatGPT) account today. A [login](#model-provider-login) says how Rome reaches it. Rome never acts or chats as this account, so it is not a [connection](../design/connections.md) and has no connected account. Rome credits lead to no account at all.

- The guardian **authorizes** Rome to run models under the account, in a browser or by entering a device code, may **cancel** an authorization still in progress, and **revokes** it to take it back. Signing in to Rome is a different act ([Connections](../design/connections.md)) and never authorizes an account.
- The account is unauthorized, authorizing or authorized. An authorized account can be **expired**, as a [grant](../design/connections.md) can, when the provider stops accepting it. Authorizing again fixes it.
- The account reports its own status ([Model provider account status](#model-provider-account-status)), with the usage it read it off. Rome reads the report and derives nothing from it.
- The account also reports what the provider lets it do: the models its plan withholds, when the provider withholds some, and whether the provider limits its usage, as a subscription is and a billed account is not. Rome keeps no table of plans. Claude says nothing about a plan's models before a turn, so its account withholds the models the provider refused to its login, from the refused turn until another login is read or Rome restarts.
- A turn the provider refuses, for the credential, for usage or for its model, is learned by the provider's adapter, which tells its own account. Claude Code words a refused model as a 404 "issue with the selected model", or as a 403 authentication failure that names the model: neither is a refused credential. The account shows it in its next report and holds a usage refusal until its end or until a later usage read shows capacity, since the provider's usage lags the turn it refused. Nothing else in Rome relays it.
- In code it is the `ModelAccount` port in [`packages/core/src/agent/domain/model-account.ts`](../../packages/core/src/agent/domain/model-account.ts), implemented by the Codex and Claude adapters. It only reports. Authorizing, cancelling and revoking are on the login's ports ([Model provider login](#model-provider-login)). The dashboard calls them. An agent's turn never does.

## Model provider account status

Whether the guardian's own account is authorized, expired or absent, and whether it is at its usage limit. The account reports it, and Rome remembers the report. An account is **available**, **unauthorized** (no account authorized), **expired** (authorized once, and the provider stopped accepting it) or its **usage limit is reached**, until a time when one is known. Expired and unauthorized outrank a usage limit. How the account reads its provider's status and usage into one of these, and what it assumes when the provider states no end, is the adapter's, not Rome's.

- Before Rome has read an account, it knows nothing about that provider and a turn treats it as available. That is about what Rome knows, not a state of the provider, so it is not a word.
- A turn never tells an account anything. What the provider's adapter learns from a turn, refused or run to its end, reaches the status through the account ([Model provider account](#model-provider-account)).
- A Claude usage limit is **unconfirmed** when the account holds it from a refused turn or an earlier read and cannot read the usage to confirm it, as when the provider's token expired while no turn ran. Only a turn renews the Claude CLI's token, so no read could end such a limit before its assumed end. A turn the guardian asked for just now at their signed-in browser, with a message of their own or a click on a [card](#provider-failure)'s Retry or switch, runs past an unconfirmed limit to check it, one turn per provider at a time. It goes there only when no other provider can run it. Background and automated turns stay refused, and so does a loopback caller acting as the guardian. A Codex limit is never unconfirmed: a Codex turn that runs does not end it. Once the provider answers the turn, the account drops the limit, unless it saw a refusal after the turn was sent, and the [continuation](../concepts/sessions.md#continuation) resumes the other stopped chats. If the provider refuses it, the account holds the new limit. A limit a usage read confirms refuses every turn.
- AI Tools shows an account at its usage limit as "Quota used up", and one whose limit is unconfirmed as "Quota status unknown", with a note that a Retry or a new message checks it. `/api/ai-tools/status` marks an unconfirmed limit with `quotaUnconfirmed` beside `quotaExhausted`.
- Rome remembers the last report so its readers can read it without waiting on the provider's process, and asks again at start, hourly, when the account says it changed, when two minutes have passed since a stated usage limit ended and when the dashboard asks. A remembered usage limit whose end has passed reads as available.
- On a ChatGPT subscription login, available ChatGPT credits can cover exhausted subscription windows when the guardian allows it. Every dashboard change from disabled to enabled needs confirmation. Enabling can [continue turns stopped by a usage limit](../concepts/sessions.md#continuation). Workspace spending limits and provider refusals still apply.
- Automatic provider and model switches never target capacity that requires ChatGPT credits. An eligible stopped turn can continue on its existing provider using allowed credits.
- Whatever asks about the guardian's own account reads the status, such as the dashboard and a tier restricted to one provider.
- In code the words and the reader's rules are in [`packages/core/src/agent/domain/model-account-report.ts`](../../packages/core/src/agent/domain/model-account-report.ts). `ModelAccounts` in [`packages/core/src/agent/application/model-accounts.ts`](../../packages/core/src/agent/application/model-accounts.ts) remembers the accounts' reports and decides when to ask. The reading of a provider's status, usage and refused turns into a report is `account-report.ts` beside the adapters. The usage switch, which says where a session may move when its provider is at its limit, is `usage-switch.ts` beside the rules.

## Model provider availability

Whether a turn can use a model provider now, read from the [login](#model-provider-login) in effect: available, expired, usage limit reached, or unauthorized only when the provider has no login at all. While Rome credits are the default, Codex is available for every turn, whatever the guardian's account says. Otherwise a turn reads the guardian's own account, so it shows the account card.

- The resolver is its one reader. A reader that asks about the guardian's own account reads the [account status](#model-provider-account-status) instead.
- In code it is `providerAvailability` in [`packages/core/src/agent/domain/provider-availability.ts`](../../packages/core/src/agent/domain/provider-availability.ts), a pure function over the account's report and the login.

## Model provider login

How Rome is let in to a model provider. A login has one of three kinds, named by what it is to the guardian and how it bills: a **subscription login** (the guardian's ChatGPT login, or the Claude CLI's login), an **API credential** (stored, or from the environment), or **Rome credits**. Each provider offers some of them. The [account](#model-provider-account) is who, the login is how. A provider has at most one login in effect. A login leads to at most one account, and Rome credits lead to none.

- The provider reports what the login allows, the models and whether it is usage limited. Who is billed follows from the login. A model session reports the kind of login each turn ran on, unset when Rome cannot tell.
- Getting a login and using one are two acts. The guardian authorizes a ChatGPT login. Rome's setup picks which login Codex runs on.
- For Codex, the Rome credits login is in effect only while the guardian is logged in to no AI account: no ChatGPT login and no Claude login. A login that expired or was revoked still counts as logged in, so a lost login or a usage limit never brings them in. The instance must be linked to Rome Cloud, and the credits must be spendable. It is one choice for the whole instance ([Rome Cloud](../concepts/rome-cloud.md#rome-credits)).
- A turn spends Rome credits only while they are the [default](#default-provider), and then every chat spends them: credits are the instance's choice, never one chat's. A chat that follows ChatGPT after its login went shows the account card, with "Use Rome credits".
- For Claude, Rome's setup picks nothing. A stored credential wins over an environment credential, which wins over the Claude CLI's login, so the guardian chooses by what they store. Where Rome found a credential is a detail of the login, not a kind.
- In code the logins and their ports are in [`packages/core/src/agent/domain/model-login.ts`](../../packages/core/src/agent/domain/model-login.ts). `CodexLogins` logs Rome in to and out of Codex and runs Codex on the login it is told to use. `ClaudeLogins` keeps the credential Rome stores for Claude and logs the CLI out, since the guardian signs in to Claude outside Rome. `claudeLogin` holds Claude's order. `ModelProviderLogins` is the revoke both adapters share. Rome's setup choice is [`packages/core/src/rome-cloud/codex-login.ts`](../../packages/core/src/rome-cloud/codex-login.ts), outside the agent context.

## Default provider

The provider every chat that follows the default runs on: Claude, Codex on the guardian's ChatGPT login, or Rome credits. Three rules decide it, and the cases below follow from them.

1. **One default.** Each chat either follows it or is [pinned to a model](#pinned-chat). A pinned chat always says so, and one tap brings it back to the default, except where the iOS and Android apps [only name its model](#pinned-chat).
2. **The default changes in three cases only:** the guardian sets it, a login when no usable account existed, and a logout of the default. Every change that moves chats asks with one "Move existing chats too" checkbox, checked, and says under it that chats where the guardian picked a model keep it.
3. **A failure changes nothing by itself.** A usage limit, an expired login or a model overload never moves the default or a chat's model. It writes a [card](#provider-failure), and the guardian clicks Retry or Switch. An overload swap lasts one turn.

The cases:

- **The guardian sets it** in AI Tools, after a confirm dialog: "Ongoing chats switch to {provider} on their next reply." While another chat would move, the dialog has "Move existing chats too". Unchecked, every existing chat stays where it runs: web chats, forks, a channel's chats and the subagents under any of them. They become [pinned](#pinned-chat) to the old provider.
- **A login while Rome credits are the default**, or with no default, makes that account the default, and every chat moves to it without a question. This is the exception to rule 2. Rome credits run only while no AI account is logged in, so once one is, no chat can stay on them: there is nothing to ask. A second login leaves the default as it is, and AI Tools offers "Set as default". That holds when the default's login has expired too: an expired login still counts as logged in, so logging in to the other account does not move the default. Expiry never moves it.
- **A logout of the default with another account logged in** makes that account the default. An expired login still counts as logged in, so the default goes to it, and the dialog warns that its login expired and asks to log in again. The dialog names the new default and asks "Move existing chats too".
- **A logout of the last account** makes Rome credits the default, when they can be spent: enabled, with a balance left. This happens only in the logout itself. A later top-up never changes the default: the chats keep showing their card, and its "Use Rome credits" is the way to move them. The dialog says so and asks "Move existing chats too". Unchecked, the existing chats stay on the logged-out provider and show the account card until a login. With none to spend, the default stays and the chats pause until a login, as the dialog says. A default that already is Rome credits stays when their balance runs out.
- A chat moves on demand, at its next real run (a message, a task chat's or a routine's run), with the note "Switched to {provider}". A running turn is never interrupted. Nothing resumes a stopped turn because the default changed.
- Rome credits can be the default only while no AI account is logged in, and AI Tools shows them only then.
- An upgrade starts from the provider the Concierge main chat runs on, else the one the order Rome used before would pick, so the chat the guardian uses most does not move. Until the accounts are read and a default is set, turns resolve in that old order.
- In code it is `DefaultProvider` in [`packages/core/src/agent/domain/default-provider.ts`](../../packages/core/src/agent/domain/default-provider.ts), kept by `DefaultProviders` in [`packages/core/src/agent/application/default-providers.ts`](../../packages/core/src/agent/application/default-providers.ts). [Provider switching follows three rules](../adrs/provider-switching-three-rules.md) records why.

## Pinned chat

A chat that does not follow the default: its owner picked its model, or it was kept on another provider, by a card's switch, by a change of the default that left existing chats where they were, or by starting as a task from a Concierge chat pinned to another provider. A chat whose model Rome chose (a Concierge chat's, a task chat's strength) is not pinned. Being pinned to a model has nothing to do with pinning a topic chat in the chat list, nor with the session's [model pin](../concepts/sessions.md#model-pin).

- On the dashboard a chat with a [quick bar](chats.md#quick-bar) marks that it is pinned with a small gray dot after its model there, and picking Auto takes it back to the default with nothing to confirm. The iOS and Android apps show a Concierge chat's model [in its composer](chats.md#model-in-the-ios-and-android-apps), where Auto does the same, and show nothing of it in a chat on a connection. In a task chat they only name the model, in the header's "…" menu (⋮ on Android), with no way back to the default there: a task chat kept on another provider goes back from the dashboard, or by a change of the default that moves existing chats. Any other pinned chat on the web shows a hint with one tap "Back to default": "On ChatGPT · Back to default" for a kept chat, "You picked Haiku 5.5 · Back to default" for an owner's pick. It is the transcript's last row: it scrolls with the chat, and new messages land above it. A member sees it on the web. Back to default asks first, naming where the chat goes ("This chat moves from Claude to ChatGPT, your default, from its next reply."), then makes it follow the default again from its next turn, on the model a chat that never left it runs: a Concierge chat on the default provider's strong model, a kept chat at the strength it runs now, since Rome chose that strength, and a model its owner picked as Auto, with the session forgetting the model it last ran, so it runs its agent's tier on the default as a new chat would.
- A chat that follows the default shows Auto in its model menu, even when Rome stored a model for it, such as a Concierge chat's strength or the one Back to default keeps. Only a pinned chat shows its model. The Auto row names the model the chat's next turn runs, as "Auto (Opus 5.6)", and the chat's ⋯ menu names the same model at its foot, on the dashboard only where the chat has no quick bar. Core decides it as the turn does, reading only: the chat's stored model after it follows the default, its session's [model pin](../concepts/sessions.md#model-pin), its agent, Rome credits and a hold. A draft names the model a new chat runs, and none once it names another agent, whose tier Rome does not preview. In a chat on a model of its own, the row names the model its next turn would run once its owner picks Auto: a Concierge chat's strong model, else the model its session last ran while that is on the default provider, else its agent's tier. So a chat that ran its owner's pick of Sonnet 5.6 reads "Auto (Sonnet 5.6)" while Claude is the default, where Back to default runs Opus 5.6. A chat held on a provider with no model of its own names none. Both name nothing, and the row names the default provider, when Rome cannot name the model, as on an Anthropic-compatible provider or while the default cannot run.
- A kept chat stays on the model it last ran, or on its strength on the other provider. One that never ran a model takes its agent's tier. A fork, a channel's chat and the subagents under any chat stay with the conversation they belong to.
- A kept chat runs on the guardian's own account, never on Rome credits. While credits are the default it shows its account's card instead. A model its owner picked runs on Rome credits at its strength while they are the default, unless the chat stayed on its provider when the default changed.
- An unchecked change holds every conversation active in the last 30 days on the old default, whatever provider its last turn ran on, since that is where it would run next. Older ones follow the new default when they run again.
- A change of the default that moves existing chats lets every kept chat follow again. A held conversation that is not a web chat, such as a channel's chat, is let go in three ways only: a checked move, choosing the current default again with "Move existing chats too", or once it has no session left. Choosing the default again is how such a conversation gets back after an unchecked logout left the only account, which is the default already. A web chat is also let go when it is deleted or its owner picks Auto in the model menu. When its owner picks a model on another provider, its hold moves there, so its subagents stay with it. A model its owner picked never moves with the default.
- A model limit may move a kept chat's turn to another model of its provider, for that turn only, as for any chat.
- The chat APIs say, beside the chat's model, whether it follows the default and, when it does not, what it is pinned to and who pinned it. Older app builds ignore the new fields.
- Wherever the server sends a phone app a model's ID to show (a pinned chat, a model switch note, a failure card), it sends the model's name beside it, so an app older than the model never shows the raw ID. The app falls back to its own table of names for an older instance or an older message.
- In code the chat's selection is stored as made by its owner or `kept`, and the other held conversations by their session, in [`packages/core/src/webchat/chat-providers.ts`](../../packages/core/src/webchat/chat-providers.ts).

## Provider failure

What happens when the provider a turn needs cannot run. Rome recovers by itself only when no context is lost, no money is spent and nobody's pick is overridden, the same in every chat:

- A temporary error (a rate limit, an overload, the network, a 5xx) gets one silent retry after about 30 seconds.
- One model at its own limit or at capacity runs the turn again on another model of the same provider, for a chat that follows the default, with a note naming both models. The swap lasts that one turn: the next turn tries the chat's own model again, and swaps again if it is still overloaded. The other model lives only in that turn: it is never stored as the chat's model, nor as the model its session last ran, so the next turn and a restart resolve what they would have without the swap. On Claude, Opus and Sonnet take each other's place, Haiku moves to Sonnet, and Fable, whose weekly limit is its own, moves to Opus. On Codex, GPT-6.3 Astra moves to the GPT-6.2 Sol its plan allows (else 6.1 Sol), Sol to Astra, and Luna and Terra to each other. Astra and Sol move to Luna, else Terra, only when the login allows no frontier counterpart, and do not move when it allows none of these.
- Nothing else recovers by itself, and nothing moves a chat to another provider, to Rome credits, to ChatGPT credits or to an API key.

Anything else shows one of three **cards**, by what the guardian has to do:

1. **Wait**: the subscription's quota is used up, a temporary error outlasted its retry, or a model the owner picked is at capacity. It offers "Switch to {other account}". A quota card promises that Rome continues ("Rome continues after 14:20") only where the [usage-limit continuation](../concepts/sessions.md#continuation) will run the stopped turn, as the continuation itself decides. Elsewhere, such as a weekly limit or a visitor's chat, it reads "Paused until 14:20", and its "Retry" reads "Continue" once that time has passed.
2. **Account**: the login expired or is missing, Rome credits are used up, or a spending limit is reached. It offers "Log in", and "Switch to {other account}" or, with no account logged in and a balance left, "Use Rome credits". Used-up credits leave no account logged in, so "Log in" is their way on.
3. **Model**: the model the owner picked is not in the plan, or the provider stopped offering it. It offers "Switch to {model}" on the same provider. On Claude the account has learned the refusal by then, so a Retry or the next turn runs the model that [stands in](#model-resolution) for it.

Every card, an account card included, also offers "Retry", which runs the stopped turn where it ran.

"Switch to {other account}" names the model that switching this chat alone runs it on, such as "Switch to ChatGPT (GPT-6.3 Astra)": the chat's own model at the same [strength](#model-strength) there, an owner's pick included. The card stores it as `alternativeModels` when it is written. A card written before that, or where the model is not known yet, names the account alone. When Claude cannot run the selected model or any of its stand-ins, the card omits the switch to Claude. With "Also make default", the chat follows the new default instead and runs what any chat that follows it runs, which for a chat Rome picks no model for is its agent's tier there and can differ from the named model.

A card's switch asks in a dialog. It moves this chat only (it becomes [pinned](#pinned-chat) to that provider), unless the guardian ticks "Also make default". That changes the default as AI Tools does, with the same "Move existing chats too", checked, shown while another chat would move. Checked, every existing chat moves at its next run, kept ones included. Unchecked, the other chats stay where they run. "Use Rome credits" makes them the default, for every chat, and names the balance. It asks no "Move existing chats too": the card offers it only when no account can run, so no chat has anywhere else to stay. An owner's pick stays theirs, at its strength on the credits.

A card's options stay as it wrote them. Clicking one that does not work now, such as a switch to an account whose login has expired, or a switch of this chat alone that would now run another model than its button names, writes a fresh card with the options that work now, and runs nothing.

A chat shows one open card. A turn refused before it started leaves nothing of its own in the chat, so when one is refused while the open card is still the chat's newest message, that card is rewritten in place with the newest refusal: a retry refused again and again adds no message and no unread count. A turn that ran and failed, or a refusal after anything newer was said, gets its own card, and the older one stays hidden under its turn.

A card's button runs the stopped turn at once, in this chat only. Nothing else resumes a stopped turn except the usage-limit continuation and the guardian's next message, which in a task chat is the Concierge's message passing a request on: a login, a top-up or a change of the default resumes nothing. A newer message in the chat answers instead, and one click, or two, runs the turn once. While the continuation runs the chat, a click runs nothing. The Concierge retries and moves its own chats, and writes their card when it cannot get past the failure: one recovery owns each failed turn. Nothing about it is stored, so a restart before the turn starts leaves the card open, to click again. A card settles to one line when a turn of its chat runs ("Switched to X, continued" or "Recovered, continued"), or says "Switched to X" when its turn did not run. The provider's own error stays behind "Details".

An unattended chat (a task chat, a scheduled run, a routine) gets its card too, and the owner's Concierge main chat gets one **notice** per incident, with links to the stopped tasks and, for the guardian's own, one push. The notice only informs: the guardian opens a task and acts on its card. Once every task's card has settled, the notice reads as one line too. A usage limit that stops a task after the reset time an open notice or its cards hold is a new incident: the earlier notice reads as one line, and the new one opens with its own push.

- The server decides the card and its actions, and a client draws them. In code the cards and notices are [`packages/core/src/webchat/provider-failures.ts`](../../packages/core/src/webchat/provider-failures.ts), and the reasons `providerFailureReason` in [`packages/core/src/agent/domain/failover-reason.ts`](../../packages/core/src/agent/domain/failover-reason.ts).

## Exact selection

A concrete model the owner picked for a chat in the model selector. The chat runs on exactly that model and does not follow the default, unless the provider refused a Claude model to the login ([Model resolution](#model-resolution)). Every other chat **follows the default**. The selector lists only the signed-in providers' models, and Auto means following the default. UI copy outside the selector names providers, never models.

## Model resolution

Which provider and model a turn uses. An [exact selection](#exact-selection) or an agent's own model resolves to exactly that model or fails, never to a substitute, with one exception: a Claude model the provider refused to the login ([Model provider account](#model-provider-account)) gives way to Rome's Claude model of the same strength, else the other one: Fable or Opus to Opus, else Sonnet, and Sonnet or Haiku to Sonnet, else Opus. For Opus and for Sonnet, Rome tries 5.6, then 5.5, skipping models the login may not run. This order applies to the first retry after an Opus or Sonnet access refusal too, not to a capacity limit. Whoever chose it could not have known before the refusal. The same holds for a tier model, a pin and a [task depth](#task-depth)'s model on Claude. When the provider refused every alternative, the ask fails, and it never moves to another provider. A one-turn move for a model's own limit, or a card's "Switch to {model}", never targets a model the provider refused to the login either. Every other ask follows the [default provider](#default-provider): its tier or strength on that provider, on the session's pinned model while the pin is on that provider.

- The resolver accepts an exact OpenCode model only when the adapter is registered and reports that model ready. OpenCode has no tier or Rome credits login. A missing model fails rather than switching to the default. The server lists only candidates the resolver can run. No OpenCode adapter is registered yet.
- A provider with a Rome login is **usable** when its [availability](#model-provider-availability) is available, or Rome has not read it yet. Resolution checks that first, and then whether the [login](#model-provider-login) in effect allows the model. So a failure is either an unavailable provider or a model the login does not allow.
- A tier that follows the default fails when the default provider cannot run. No other provider stands in.
- A tier restricted to one provider asks about the guardian's own account, so Rome credits do not count for it.
- **Tier models** are the guardian's choice of model for each tier and provider. A provider with none chosen uses Rome's default for the tier: on Codex, GPT-6.3 Astra for large, GPT-6.2 Sol for medium and GPT-6 Luna for small. When the account may not use that model, large falls back as [model strength](#model-strength) says, medium to GPT-6.1 Sol and then GPT-5.6 Terra, and small to GPT-5.6 Terra. On Rome credits, Rome does not count on GPT-6.2 Sol until the gateway lists it among the models it serves, so until then medium, and a chat last run on GPT-6.2 Sol, run GPT-6.1 Sol. The medium list is `CODEX_MEDIUM_SELECTIONS` in [`packages/api-types/src/models.ts`](../../packages/api-types/src/models.ts). The stored setting keeps its older name, `tierModelMappings`.
- In code the ask is `ModelResolutionRequest` and the rule is `resolveModel` in [`packages/core/src/agent/domain/model-resolution.ts`](../../packages/core/src/agent/domain/model-resolution.ts), a pure function over the facts the resolver reads. `ModelResolver` in [`packages/core/src/agent/application/model-resolver.ts`](../../packages/core/src/agent/application/model-resolver.ts) reads them and words a failure for the wire.

## Model strength

How strong a model a chat runs on, per provider: **fast** is the provider's medium-tier model (Sonnet on Claude, GPT-6.2 Sol on Codex), **strong** its best (Opus on Claude, GPT-6.3 Astra on Codex). On Codex, strong falls back to GPT-6.2 Sol, then GPT-6.1 Sol, then GPT-5.6 Terra, and fast to GPT-6.1 Sol, then Terra, when the account may not use the model. A Sol or Terra that is the account's strong model counts as strong, so a chat on it stays strong when it moves. Codex's large [tier](../concepts/agents.md#model-selection) runs the same strong model. The list is `CODEX_STRONG_SELECTIONS` in [`packages/api-types/src/models.ts`](../../packages/api-types/src/models.ts).

- A Concierge chat runs the strong model of the default provider. A topic chat starts on it as Rome's choice, whatever the main chat runs, and a Concierge chat on another model Rome chose moves to it before its next turn.
- The Concierge picks a [task depth](#task-depth) for each task chat it starts, and Rome stores the depth's model as the task chat's [selection](#model-selection), made by Rome, together with the depth's reasoning effort. A selection Rome made follows the default provider at the same strength. A task on another agent with no depth runs as that agent is set up, on its tier or its own model, and is kept nowhere. On a Claude that is an Anthropic-compatible provider no model is stored, as for a Concierge chat, and the task runs by its agent's tier, held there when its Concierge chat is.
- A task chat starts where its Concierge chat runs. When that chat is [pinned](#pinned-chat) to a provider other than the default's, the task's model is picked on that provider at its strength, and the task is kept there with its subagents, as a card's switch keeps a chat. It stays there when the Concierge chat later moves: only tasks started after a switch follow it. While Rome credits are the default no task is kept, since a kept chat never runs on them. [Task chats start on their Concierge chat's provider](../adrs/task-chats-start-on-their-concierge-chats-provider.md) records why.
- When the guardian names a model for a task, the Concierge passes its exact [selection](#model-selection) instead of a strength. It is stored as the owner's, so the task chat is [pinned](#pinned-chat) to it and does not follow the default provider.
- In code it is `ModelStrength` and `followingSelection` in [`packages/core/src/agent/domain/model-strength.ts`](../../packages/core/src/agent/domain/model-strength.ts).

## Task depth

How much a task chat the Concierge starts gets: **quick**, **standard** (the default) or **deep**. Each depth is a model and a reasoning effort per provider, aligned across them: quick runs the provider's medium-tier model (Sonnet on Claude, GPT-6.2 Sol on Codex) at medium effort, standard its best model (Opus, GPT-6.3 Astra) at medium, and deep the same best model at high. On Codex each falls back down its list as [model strength](#model-strength) says.

- The Concierge picks a depth by what the task's result needs, not by how much work it is. The model is what quick lowers, so quick is for a mechanical step whose result needs no judgment, and never for a result the guardian acts on where a misreading costs much, such as a legal, immigration, tax or money matter. The effort is what deep raises, so deep is for work that needs hard reasoning, such as an intermittent bug or a cause an earlier attempt missed, and not for a change that is only large or an ordinary bug. The rules are `chat_start`'s `depth` description, in [`task-depth-copy.ts`](../../packages/core/src/concierge/task-depth-copy.ts).
- The Concierge names the depth as `chat_start`'s `depth`. A model or an effort the guardian names for the task is passed exactly as well and wins over the depth's. A scheduled task runs every run at the depth it started with, so `chat_start` with a `schedule` on main refuses to start one without a depth, unless the guardian named both a model and an effort. A scheduled task a connection suggests starts at quick.
- `chat_send`'s `depth` moves an existing task to another depth from its next turn: its effort, and its model on the provider it runs on unless its owner picked that model. A depth only goes up: the Concierge lowers one only when the guardian asks, since a change of effort makes the task's model read its whole conversation again uncached.
- The Concierge moves a task to deep when the guardian finds its result not deep or careful enough, and on its own for one reason only: in a turn the Concierge or the task's own schedule started, a check the task ran itself, such as its tests, a build or a type check, still fails in what it was asked to make work. It then says so when it tells the result. A failure outside that work, such as a missing login, the network or a check of code it did not touch, does not count. When a task says it did not check its result or did only part of the work, the Concierge judges whether that leaves a real gap: it sends the task back at the depth it has, or tells the result, and does not ask the guardian whether to run it again.
- Only the model and effort are stored. A task that moves to another provider keeps its [strength](#model-strength), which maps quick between Sonnet and Sol and standard and deep between Opus and Astra. A task that follows the default resolves a new depth on the default it moves to; on Rome credits its Codex model is one the gateway serves. A Claude task on Opus 5.5 or Sonnet 5.5 still counts as its depth at the matching effort unless a custom mapping names another model. A task's `<task_events>` entry reads its depth back from them (`depth`), and leaves it out when they match no single depth, as for a model its owner picked.
- A chat that stores its own effort, as a task chat stores its depth's, runs every turn at it, whatever a message names. A task chat's composer shows its model and effort as a plain label, such as "Opus 5.6 · medium", not menus, and names its depth on hover. The iOS and Android apps show the same line at the top of the task chat's "…" menu (⋮ on Android). The guardian asks the Concierge for another depth. A chat that stores none shows and changes the dashboard's effort.
- The guardian may set a depth's model or effort per provider in the `taskDepthMappings` setting.
- `pnpm task-depth:stats` reports, by depth, what a task costs, how often one moves up, how often its work starts again as a new task, and how often a deep task ends within a few model calls. It reads the `concierge.task_depth` log line of each start and move and the `model.turn` spans from rome-obs, and, with `--db`, task names from the instance's database ([`scripts/task-depth/`](../../scripts/task-depth/stats.ts)).
- `pnpm task-depth:pick` asks a model, through the Codex or Claude CLI, which depth the Concierge's instructions give each of a set of labelled requests, and reports how many match ([`scripts/task-depth/pick-cases.ts`](../../scripts/task-depth/pick-cases.ts)).
- Not the model [tier](../concepts/agents.md#model-selection) (large, medium, small) an agent asks for, nor the access tier of a turn.
- In code it is `TaskDepth` and `selectionOfDepth` in [`packages/core/src/agent/domain/task-depth.ts`](../../packages/core/src/agent/domain/task-depth.ts).

## Model selection

A model a guardian picks by name for a chat, such as `anthropic/claude-sonnet-5-5` or `openai/gpt-6-luna`, and the provider that serves it. It is one of a fixed list in the shared model directory. Leaving the choice to Rome ("auto" in the dashboard) is not a selection but the absence of one, so the resolver picks by [tier](../concepts/agents.md#model-selection) instead.

- An OpenCode candidate is a fixed model Rome knows but may not offer. Picking it requires the same model to be ready as when the server listed it. It cannot be a default. A new web chat can start on it. Changing to or from it requires a new chat.
- A model selection is a fixed provider and complete native model ID. The shared directory is `@rome/api-types/models`. The provider-qualified key is `<provider>/<native-model-id>`. Native punctuation, dates and context suffixes are part of the identity. Names are display only.
- The model menu names the version a selection sends. A clearer name never changes a saved selection's provider or model. Only the boundary reader accepts the frozen legacy selection vocabulary. It never interprets a native floating alias as a saved choice.
- Chat APIs use the existing string `largeModelSelection` for the same provider-qualified key as storage. No parallel identity field is needed. `auto` clears an exact pick and remains a resolution strategy, not a model alias.
- `GET /api/models` lists the directory for a model picker, in the order to show it: each selection with its name, whether it is one of the few **common models** shown first, and whether a signed-in provider can run it. It also names the model Auto runs in a new chat. The iOS app reads it, so a new model needs no app release. The dashboard ships with core and reads the same directory and common models from the shared package.
- Startup migration replaces known saved menu choices and their preference with the directory's original fixed targets. Unknown saved choices remain visible and fail closed. A [retired](../adrs/fixed-model-identities.md#retiring-a-model) model's saved choices move to the newest model of its line. Successful-turn model records are not rewritten, and a saved choice with unknown provenance is never promoted to a stronger model. The one exception is a Concierge chat on its old default, Sonnet, Luna or Terra, where Rome put it before chats recorded who chose: it is recorded as Rome's, so it moves to the strong model.
- A chat's selection records who made it: its **owner**, from the model menu or a first message that named a model, which is an [exact selection](#exact-selection), or Rome (**auto**), as for a Concierge chat's model or a task chat's [strength](#model-strength). A selection Rome made follows the [default provider](#default-provider), unless the chat is kept on another provider. A kept selection and the owner's are [pinned](#pinned-chat): neither moves with the default.
- In code it is `ModelSelection` in [`packages/core/src/agent/domain/model-selection.ts`](../../packages/core/src/agent/domain/model-selection.ts). The webchat settings that store a guardian's pick read it from there.
