# Rome Cloud

Rome Cloud is the operator-run service that complements Rome instances. Where each Rome instance serves a single [guardian](../design/access.md), Rome Cloud is the shared piece of infrastructure that sits in front of all of them.

It plays seven roles:

- **Tenant provisioner** — provisions a Rome instance per paying user, manages domains and certificates.
- **Identity provider for instances** — authenticates a guardian against their Rome Cloud account when an instance signs in, and issues the durable instance credential ([Instance sign-in](#instance-sign-in)).
- **Third-party OAuth broker** — runs the start/callback flow for providers like Google or GitHub, then hands the access token to the requesting Rome instance via a PKCE-bound handoff ([OAuth handoff](#oauth-handoff)).
- **App store backend** — hosts the publicly available [app](apps.md#rome-apps) listings (see [App store](apps.md#app-store)).
- **Rome credits provider** — serves Codex through an inference gateway that bills the instance's Rome credits while the guardian is logged in to no AI account and the account has credits to spend ([Rome credits](#rome-credits)).
- **Voice input provider** — hands a signed-in instance a short-lived credential for a transcription provider, one per listening session ([Voice input](#voice-input)), and one for a speech provider, which the instance reuses until shortly before it expires ([Voice conversation](#voice-conversation)).
- **Usage collector** — receives the usage a signed-in instance reports about its own turns, action runs, guardian sign-ins, listening sessions, and speech sessions ([Usage reporting](#usage-reporting)).

**Contracts:**

- A Rome instance degrades gracefully without Rome Cloud: only centralized provisioning, third-party OAuth, app-store installs, and usage delivery are lost. Everything local keeps working.
- The identity-provider role and the third-party OAuth broker role are distinct trust roots: the former authenticates *who owns this instance*, and never brokers a third-party provider token.
- App-store listings and versions obey the store contracts (immutability, monotonic SemVer, full retention) stated in [`apps.md`](apps.md#app-store).

**Not to be confused with:**

- **[Instance](deployment.md#instances)** — an instance is one deployment serving one guardian. Rome Cloud is the shared service in front of all of them.
- **[App store](apps.md#app-store)** — the store is one Rome Cloud-hosted surface, not the service itself.

## Instance sign-in

An instance authenticates its guardian to Rome Cloud over a standard OAuth 2.0 / OIDC surface: one front-channel `/oauth2/authorize` and one back-channel `/oauth2/token`. Sign-in yields a signed identity assertion, and an enrolling instance also receives its durable instance credential.

**Contracts:**

- Two endpoints, with the grant selected by scope — never one endpoint per flow variant. Scope `openid` returns the login assertion. Scope `openid instance:enroll` also mints the durable instance credential.
- A code minted for one scope can never be redeemed for another.
- Identity is a verifiable token. The assertion is asymmetrically signed, and the instance verifies it against the published JWKS, selecting the key by `kid` — so key rotation is additive, with no client change. The issuer is validated ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207) mix-up protection), and the subject is the authenticated account. No separate unsigned identity body exists to reconcile against a second lookup.
- Rome Cloud proves who signed in, and the instance decides the role from its own [guardian](../design/access.md) seat, on the browser and native sign-in alike. Rome Cloud also issues a code for a hosted `https://<slug>.<PANTHEON_DOMAIN>` origin only to that instance's owner. A [visitor](../design/access.md) never signs in through this grant, from a browser or the native app ([decision](../adrs/visitor-grant-for-native-visitors.md)).
- Sign-in never moves the seat. An existing seat signs in only the account it is bound to. A seat with no recorded account takes the signed-in account only while the guardian is signed in, or at the hosted origin where Rome Cloud has checked the owner; otherwise the guardian is asked to sign in with the password first. A refused sign-in never links the box.
- An instance sends its whole dashboard allow-list to Rome Cloud on every save and once at start, so Rome Cloud can list the instance to its visitors. Rome Cloud's copy only lists instances and issues visitor codes, and a copy that lags never grants reach ([decision](../adrs/instance-syncs-visitor-allow-list-to-rome-cloud.md)).
- PKCE S256 is mandatory on every authorization, and codes are single-use.
- A guardian browser sign-in finishes only in the browser that started it. Starting sets a short-lived attempt cookie, and the callback refuses a state that cookie does not name, so a callback URL completed under another account cannot sign someone else in.
- Rome Cloud's links into an instance land on `/login?via=cloud`, which starts the sign-in without a click. The hint is dropped on arrival, and a failed attempt returns to the plain sign-in page, so it never loops.
- On an instance with no [guardian](../design/access.md) seat, sign-in completes setup. The instance creates the seat and reads the signup survey from Rome Cloud's whoami `account.survey`. It names the guardian and the agent from the survey, falling back to the assertion's `name` claim (then the local part of its email) and a preset agent name and purpose. It writes the survey's background into the guardian's profile memory once, turns the Concierge on, and marks setup complete. The guardian lands in the Concierge's main chat. When the survey asked Rome to follow Gmail or GitHub, the instance has already sent the guardian's message there ("Help me follow Gmail and GitHub."), so the Concierge answers it as any other: it follows a connected service, and shows a connect card for one that is not connected yet. A survey that asked for none sends nothing. Reading the survey is best effort: a failure or a missing survey keeps the fallback names.
- Creating the seat also connects email without a click. The instance provisions the account's `<slug>@romeos.cc` inbox in the background and connects email, so the redirect never waits on it. It skips this when an email connection already exists, and a failure leaves the Connect button in settings as the fallback. Signing in to an existing seat never connects email.
- An enrolled instance whose seat has never had email connects it the same way at boot. This covers seats created before sign-in connected email, and a seat whose first provision failed. An instance that has ever had email is never reconnected, including one whose guardian revoked or removed it.
- The durable instance credential is presented only to Rome Cloud, never to a service edge. Possession of it is the only way to act as the instance, and revoke is terminal ([decision](../adrs/no-rebind-from-public-instance-id.md)).

**Not to be confused with:**

- **Rome Cloud dashboard login** — the password or Google login with its own session cookie. Instance sign-in consumes that session at authorization and never replaces it.
- **[OAuth handoff](#oauth-handoff)** — the broker trust root. Sign-in asserts who owns the instance and never carries a provider token.

## OAuth handoff

The handoff is the last leg of brokered third-party OAuth: a short-lived, single-use code that the guardian's browser carries from Rome Cloud's consent flow to the requesting instance, which redeems it for the provider token on the back channel.

**Contracts:**

- The handoff is PKCE-bound. The instance holds the code verifier server-side, Rome Cloud stores only the challenge, and the browser carries only the code and `state`.
- Redemption is back-channel and authenticated by the instance credential, on the brokering endpoint — never on the identity endpoints ([decision](../adrs/separate-brokering-sts-over-shared-token-endpoint.md)).
- Rome Cloud releases the token only when the verifier hashes to the stored challenge, the redeeming instance belongs to the account the handoff was issued to, and the handoff is unexpired and unconsumed.
- No shared bearer service token exists: a leaked handoff URL is not sufficient to redeem a provider token.
- Every redemption rejection is `invalid_grant` on the wire, with a description naming the failed precondition.
- Provider tokens delivered by the handoff never leave the instance's backend ([why Rome Cloud holds the grant](../adrs/rome-cloud-held-delegated-grant-over-service-account-key.md)).
- Disconnecting a provider is instance-local: the instance deletes its token material, and the account-level grant Rome Cloud holds persists.

**Not to be confused with:**

- **[Instance sign-in](#instance-sign-in)** — the identity trust root. The handoff delivers a provider token and never asserts who owns the instance.
- **Sign-in links** — Rome Cloud-side records of which external account signs a user in. They hold no token and are independent of provider connections ([decision](../adrs/sign-in-links-separate-from-provider-connections.md)).

## Rome credits

Rome credits are an account-wide allowance that Rome Cloud serves through its inference gateway. An instance that has a Rome Cloud origin and an instance credential can run Codex on them.

**Contracts:**

- Codex has one [login](../domains/agents.md#model-provider-login) for the whole instance, chosen from the guardian's logins and the account's credits. Rome credits are the login only while the guardian is logged in to no AI account: no ChatGPT login and no Claude login. A login that expired or was revoked still counts, so it does not bring them in: the chat shows a card to log in again. The instance needs a Rome Cloud origin and a credential, and the last read of the account's credits must have found inference enabled and a positive available balance. AI Tools shows Rome credits, with their remaining balance, only while no account is logged in. The first login hides them, and the balance stays in Rome Cloud until the guardian logs out of every account. An account with no grant, a disabled account, and a used-up balance leave Codex on the subscription login with no account behind it, so no request reaches the gateway. A ChatGPT login whose token was revoked, or that Codex rejects, counts as disconnected and shows as needing re-login whichever login Codex runs on. ChatGPT usage limits and quota probes never change the login.
- Rome reads the account's credits at startup, when the credential changes, on each Codex status refresh, and after the gateway refuses a model. Each read can start or stop Rome credits, so a new grant or a used-up balance changes the login at the next status refresh, which runs hourly. A read that cannot reach Rome Cloud keeps the current login.
- A login change restarts Codex, which fails the turns running at that moment. A new credential on Rome credits is a login change.
- A Codex turn waiting to start fails if Codex restarts on another kind of login first.
- Rome credits and a ChatGPT plan are two logins to Codex. On Rome credits, Rome uses only the Codex models the gateway reports serving the account, and needs no plan entitlement for them. The gateway matches a model name exactly, so a dated or differently spelled name of a served model is not served. Codex reads the list when Rome credits become the login, on each status refresh, and after the gateway refuses a model, so a model the gateway starts serving is picked up at the next status refresh. While the gateway has reported no list, Rome assumes it serves Sol and Luna.
- A tier resolves under credits as it does under a ChatGPT plan, then falls back to a served model: a tier that would run Sol or Luna runs Terra when the gateway serves only Terra. Credits do not serve a tier when the gateway serves none of its models.
- Moving between Codex on a ChatGPT login and Codex on Rome credits keeps the chat's thread: it is a login change, not a provider switch.
- A custom tier mapping, a [model pin](sessions.md#model-pin), or a selected model that the current login cannot run fails with `model_unavailable` until the guardian selects another model or the session ends. Under credits that is a model the gateway does not serve. Under a ChatGPT plan it is a model the plan does not include. A pin that one login runs can therefore fail after the login changes.
- An agent pinned to Codex by tier, such as the image generation agent, still needs the ChatGPT login, because the credits gateway rejects ChatGPT's hosted tools.
- The gateway answers a used-up balance with `402 insufficient_credits`. The turn fails with `credits_used_up`. The instance does not check the balance before each turn, so a balance used up between reads fails turns this way until the next read ends Rome credits.

## Voice input

Rome Cloud provides the transcription service behind dictation in message fields. It holds the provider's credential, so a guardian on a signed-in instance sets nothing up. The instance holds no long-lived credential for a transcription provider.

**Contracts:**

- For each listening session the instance asks `POST /v1/transcription/sessions`, as the instance. Rome Cloud answers the provider, its address, the model, a credential that lives a few minutes, and a session id.
- `GET /api/voice-input` names the provider and its host from `GET /v1/transcription/provider`, which mints no credential. When Rome Cloud cannot be reached or has no provider set up, it says so and names none. Settings never names the provider or its host: it shows a Voice input row only when Rome Cloud cannot serve voice input, saying why.
- The audio goes from the browser to the guardian's own Rome and from there to the provider. It never passes through Rome Cloud, and Rome keeps none of it.
- When the guardian turns on voice terms, the instance also sends the list from `voice-terms.md` to the provider. Rome Cloud sees neither the audio nor the terms. The list is off by default. See the [file format](../../packages/core/memory.example/README.md#voice-terms-memoryvoice-termsmd).
- The instance drops filler sounds that stand alone, such as 嗯, 呃, um and uh, before the text reaches the message field. Words that hold the same characters, such as 好啊 or umbrella, stay. So does a filler that asks, such as 嗯？, and a dictation that is only a filler, such as a lone 嗯 meaning yes.
- A refusal carries a reason code, such as `voice_input_rate_limited`. The message field shows it and keeps the words heard so far.
- Rome Cloud allows voice input per account. For an account it does not allow, both routes answer 403 `voice_input_not_allowed`, and the dashboard shows no voice control and no voice input row in Settings.
- An instance that is not signed in has no voice control. One whose credential Rome Cloud refuses asks the guardian to sign in again.

## Voice conversation

Voice conversation mode lets a person on the [team](../design/access.md) talk with a chat's agent hands-free. The conversation in [`packages/core/src/voice-conversation/`](../../packages/core/src/voice-conversation/) runs on the instance: a client streams microphone audio to `/ws/voice-conversation` and plays the audio that comes back. The instance listens on a Rome Cloud transcription session, as [voice input](#voice-input) does, and sends each turn the speaker finishes to the chat as their message. The speaking module in [`packages/core/src/voice-output/`](../../packages/core/src/voice-output/) turns the reply into audio through a speech provider, on a credential from Rome Cloud. It follows the voice input list: an account Rome Cloud allows voice input gets it, and no other account sees it. The dashboard and the iOS app offer it in a Concierge chat.

**Contracts:**

- It has no feature gate. Rome Cloud's voice input list decides it, as it decides the microphone. Rome asks for a speech credential only when a conversation starts.
- Settings picks the voice Rome speaks in, from six of the speech provider's English voices, three female and three male, and how fast, from 0.9 to 1.3 times the voice's own pace. `GET` and `PUT /api/voice-conversation/settings` read and keep them, for anyone on the team. Each conversation reads them as it starts, on the web and in the iOS app. Without a pick, Rome speaks in the voice Rome Cloud names, at its own pace. A picked voice takes the place of that one. `POST /api/voice-conversation/preview` speaks a sample sentence in a voice at a speed, as a conversation would speak it, on a speech session of its own, and answers a WAV file that streams as the provider speaks, so Settings starts playing a voice as soon as it is picked.
- With no credential source, Rome says speaking is not set up. It does not fall back to a long-lived provider key.
- The instance asks `POST /v1/speech/sessions`, as the instance. Rome Cloud answers the provider, its address, the model, the voice, a credential, when the credential expires, and a session id. The credential opens new streams for about an hour.
- An account holds at most five unexpired speech sessions, and Rome Cloud cannot end one early. So the instance keeps one session and its credential in its settings, and uses it for every conversation, also after a restart. It asks for a new session only when the one it has expires within 5 minutes, or once the provider has refused its credential. A session another sign-in opened is never reused. `GET /api/settings` never shows it, and `PUT /api/settings` cannot write it.
- Rome Cloud allows speech to the accounts it allows voice input. A refusal carries its reason code, such as `voice_input_not_allowed` or `speech_rate_limited`. `speech_not_configured` means speaking is not set up. `provider_unavailable` and `speech_unavailable` are passing failures.
- The text Rome speaks goes from the instance to the speech provider. It is a new outbound flow that [voice input](#voice-input) does not have.
- Each sentence is its own stream at the provider, so its audio starts without waiting for later text. A session runs two streams at once by default, and more sentences wait their turn in order. The provider allows three streams at once per account by default. When it has no room for a stream, the session puts that sentence back at the head of its queue, runs no more streams than are running then, and starts the sentence again when one ends. When none of its streams is running, it tries again after 250 ms, 500 ms, 1 s, then every 2 s. A sentence fails with a `busy` error only after those waits add up to 10 s, or when the provider refuses the connection itself as one too many.
- Stopping speech drops the audio of every running and waiting sentence at once, without waiting for the provider to confirm.
- A speaking session outlives its credential. When the provider refuses it, as it does for a new stream once the credential has expired or been revoked, the session asks for a new one, moves to it, and says again each refused sentence none of whose audio came. Sentences already speaking finish on the old credential. It does this once until audio comes again, so a credential refused from the start still fails. When no fresh credential can be had, a refusal 30 s later asks again. Across a renewal, sentences may start out of the order they were said. The caller plays them in its own order.
- Errors and logs never carry the credential.
- Only the team may open `/ws/voice-conversation`, as [access control](../design/access.md) describes, and only while Rome Cloud allows the guardian's account voice input: otherwise the path answers 404. Rome asks Rome Cloud's list only after the upgrade proves the caller is on the team, so no other caller makes it ask. The messages are in `@rome/api-types/voice-conversation`.
- `GET /api/voice-conversation` answers whether this caller can start a conversation now: on the team, with the guardian's account on the voice input list, and with speaking set up. Only then does a Concierge chat show the voice conversation button beside voice input. A new topic chat shows it too, and starting a conversation there creates the chat first. While a conversation runs, a capsule above the message field shows whether Rome is listening, thinking or speaking, and mute and end take the place of send. The speaker's words grow in a faint bubble at the end of the chat as Rome hears them, and once Rome sends the turn, the message it was sent as takes the bubble's place. A turn the chat refuses stores nothing, so the chat loads again without it. Starting a conversation closes a reply chain in focus and scrolls to the newest message, so the bubble is in sight. Under the capsule, while Rome speaks, the sentence it says shows as its audio starts, until that audio has played. Muted, the page sends no microphone audio. Words Rome heard but had not sent when the conversation ends wait in the message field and the chat's draft, unsent, unless they began while Rome spoke or just after, when they may be its own voice. Hiding the message field, such as to share the chat, ends the conversation.
- On the iOS app a conversation goes on with the screen locked or another app in front, as a call does. While it runs, the Lock Screen and the Dynamic Island show a Live Activity: Rome's mascot, the time since the conversation started, and buttons to mute and end the conversation. The time counts up each second, as on a call. It holds no words, and a tap outside the buttons opens Rome. A call or Siri pauses it, and once that ends it goes on, unless the system keeps the microphone, when it ends with a line that goes by itself. iOS may never say a call ended, so the app coming to the front resumes it too. When the audio cannot start yet, as with the phone locked, it waits for the app to come to the front, and a pause that lasts 10 minutes ends it. Rome's words said meanwhile are not played late. When the connection drops after Rome has answered once, the microphone goes on and the app calls Rome again until 30 s after the first drop, a new conversation in the same chat. Those 30 s do not run while a call pauses the conversation, and a connection found dropped when the audio resumes gets 30 s from then. A first connection that fails ends at once, so a refusal shows. On a reconnect the microphone's audio is dropped, not held, until Rome says it is ready, so a slow handshake sends no burst. On the first connection it is held and sent, so the first words are kept. What Rome was saying is lost, and its reply stays in the chat. A Bluetooth headset taken off moves the conversation to the phone's own microphone and speaker.
- While the phone app's voice conversation reads out the reply to a spoken turn, its chat counts as watched on that person's phone, as the chat on its screen does, so the Concierge does not also push the reply they hear ([notification delivery](../architecture/notification-delivery.md)). Once that reply is read, the chat pushes as usual, so a task's result that arrives between turns still reaches them. A dashboard's conversation does not count.
- The iOS app offers the same button in Chat and topic chats, never in a task chat, and asks `GET /api/voice-conversation` as it asks for voice input. It records and plays on one audio engine with the system's voice processing on, so iOS takes Rome's own voice out of what the microphone hears. The screen stays on while it runs with the app in front. Unlike voice input, it goes on with the app in the background, as the next item says.
- The listening stream asks the provider where each turn ends. A finished turn goes to the chat as the speaker's message and ends any turn the chat is running. Only a Concierge chat the speaker may open takes it, the main one or a topic chat. Rome checks the chat when the conversation starts, before it opens any session, and sends each turn as the speaker's own message. Its prompt opens, for that turn only, with a note that it was spoken on a call: the agent answers as a secretary on the phone, with the conclusion first in a sentence or two, no echo of the speaker, no follow-up questions, no formatting, at most two options to decide, and details left to the chat. Anything that needs its original text to decide, such as a pull request's text, a merge, an email, spending or an approval, is only mentioned and never settled by voice. The stored message has only the words.
- An agent whose text is private, such as the Concierge, answers with the messages its tools add to the chat, and its own text, such as a closing "done", is never shown. For such a chat Rome speaks the text of the messages the answering turn adds to that chat, and says once that a card or anything else it cannot say is in the chat. After the turn ends it waits up to 5 s for the chat to store the turn's last messages, such as a card. Once the conversation stops waiting for a turn, because the speaker spoke again or hung up, it lets go of the messages it gathered for that turn, also when the turn never came.
- The reply is spoken sentence by sentence as it streams. Markdown marks and addresses are not read. The first code block or table becomes one sentence saying the details are in the chat, and the rest are skipped. Text before a tool call is spoken before the call. Rome adds no words of its own while the agent works. Until the reply says anything, a soft tone tells that the agent works: half a second into its first working tool call, such as a data read or starting a task (the calls that show a message working), or after 5 s of thinking with no such call, then every 8 s. Once anything is said, no tone plays for that turn, so none follows the answer. The tone is not speech: Rome stays thinking.
- Speaking over the reply stops it at once: Rome stops the speech streams, tells the client to drop audio not yet played, and listens. It counts as speaking over the reply at three Chinese characters or two English words that are not Rome's own words coming back through the microphone. A turn of that length made only of Rome's own words, begun while Rome's audio still played, is dropped. A turn begun after Rome stopped, or a shorter one, is the speaker's.

## Usage reporting

A signed-in instance reports one usage event per [turn](sessions.md#turn), one per app or [routine](data.md#routines) action run, one per guardian sign-in, one per listening session on a Rome Cloud transcription session, and one per Rome Cloud speech session to Rome Cloud. A turn event carries its token counts, the model, who paid the provider, where the work came from, and what set it off. Rome Cloud joins turn events to the Rome credit charges its inference gateway recorded. The two sources stay separate ([decision](../adrs/instance-reported-usage-beside-credits-ledger.md)).

**Contracts:**

- Every turn the instance runs while signed in yields one turn event keyed by the turn id, failed and interrupted turns included. Subagent and fork turns are their own events.
- A turn event's kind is `chat`, `channel`, `app`, `routine`, or `other`. A subagent or fork turn takes the kind of its root session, found when the event is recorded.
- An action run event covers a finished top-level action execution that a routine fired, that an app called itself, or that a webhook sent to an app's action. An agent's tool calls are not action runs. Turn events count their model work.
- Turn and action run events carry a trigger, which records what set the work off:
  - `user`: a person did. This covers a chat or channel message, an app call from a signed-in guardian or visitor session, and a routine's **Run now**.
  - `schedule`: a schedule trigger fired a routine.
  - `event`: an event trigger fired a routine, or a webhook reached an app's action.
  - `background`: an app's own code ran with no person behind it. A guardian call over loopback (the agent or a CLI in the container) counts here, including a **Run now**. So does a sessionless call to an app, which may be a machine webhook or a person on a public page. So does the skill review Rome starts on its own after a main-agent turn with many tool calls.
  - `unknown`: none of the above can be told.

  A turn takes the trigger of its root session's chain. A routine run records what fired it. A run recorded before runs stored that takes its routine's current trigger. A retried fire has no run of its own, so it takes the trigger shared by the routines with its name, or `unknown` when they differ.
- A login event records each time the guardian signs in to the instance. Its kind is the sign-in method: `password`, `onboard`, `oauth`, `rome_cloud`, or `rome_cloud_native` for the desktop and mobile apps. An OAuth redeem by a guardian who is already signed in connects a provider and is not a login.
- A transcription event records each listening session. It carries Rome Cloud's session id, the provider, the model, the seconds of audio sent, and why listening stopped. The seconds are the instance's own count of the audio it forwarded, for analytics. What Rome Cloud pays the provider comes from the provider's records.
- A speech event records each speech session, once, 6 minutes after it expired, when no stream opened on it can still be speaking. It carries Rome Cloud's session id, the provider, the model, the characters of text spoken, and the seconds of audio returned, added up over every conversation on the session and across restarts. A sentence's text counts once its first audio arrives, so a sentence stopped before it was spoken does not count. A session whose credential the provider refused counts as expired at the refusal. The instance reports at startup what an earlier run left. It keeps the counts with the session until the event is queued, and tries again a minute later when it cannot be, or while it is signed out. A session another sign-in opened is dropped, not reported.
- A turn event carries the kind of [login](../domains/agents.md#model-provider-login) the turn ran on: `subscription`, `api_credential`, or `rome_credits`. It is left out when Rome cannot tell. Instances older than the field sent `funding` instead, which Rome Cloud still reads.
- A Codex turn event carries Codex's own turn id. Codex sends the same id on every gateway request, which is the join key for credit charges.
- Events carry no prompt, output, contact, or routine name. An app appears as its App Store listing id or `first-party:<app id>`. Any other app appears as `local`.
- Events queue in the instance database and are delivered at least once. Rome Cloud stores each at most once. A turn, action run, or login that happens while the instance is signed out of Rome Cloud is not recorded, and neither is an action run that ends in the first minute after signing in. Signing in again makes the instance a new one in Rome Cloud, so events still queued from the earlier sign-in are dropped rather than reported under the new one. A queued event older than 30 days is dropped.
- Usage events never move money. Rome credit charges come only from the gateway's own ledger.
- The guardian cannot turn reporting off.
- A session reports each ended turn, and the metrics of its turns, through the `TurnUsageReporting` port in [`packages/core/src/agent/domain/turn-usage-reporting.ts`](../../packages/core/src/agent/domain/turn-usage-reporting.ts).

**Not to be confused with:**

- **Telemetry** — the OTEL traces and metrics in [observability](../architecture/observability.md) are aggregated operational signals with no delivery guarantee. Usage events are per-turn records that are delivered and deduplicated.
- **Rome credits usage** — the credits balance and recent gateway requests an instance reads from Rome Cloud. That ledger covers only gateway traffic, and usage events cover every login kind.
