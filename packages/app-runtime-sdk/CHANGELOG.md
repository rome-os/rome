# @rome-os/app-runtime

## [0.12.0](https://github.com/rome-os/rome/compare/app-runtime-v0.11.10...app-runtime-v0.12.0) (2027-01-01)


### ⚠ BREAKING CHANGES

* **events:** search only events that services declare ([#4326](https://github.com/rome-os/rome/issues/4326))
* **apps:** ctx.connections.invoke no longer deduplicates writes by requestId. A retried write may repeat its effect. The duplicate result and the request_id_conflict, request_in_progress and rate_limited codes are no longer returned.

### Features

* **apps:** call connections directly from the app broker ([#3899](https://github.com/rome-os/rome/issues/3899)) ([40343ba](https://github.com/rome-os/rome/commit/40343ba1a8b6224282642f881fee43b7405f0773))
* **devices:** give agents each device tool as its own action ([#4092](https://github.com/rome-os/rome/issues/4092)) ([c0690c3](https://github.com/rome-os/rome/commit/c0690c361116249180027b705fb44d5974ffad25))
* **events:** ask for one account's events in a catalog search ([#4230](https://github.com/rome-os/rome/issues/4230)) ([0ea439a](https://github.com/rome-os/rome/commit/0ea439a3cf89cd8e92d27982770482fa23b336cf))
* **events:** name the connected accounts in event search results ([#4357](https://github.com/rome-os/rome/issues/4357)) ([62f8db6](https://github.com/rome-os/rome/commit/62f8db612b7ceab9fbeb0eb01f6867063d22bd80))
* **events:** search only events that services declare ([#4326](https://github.com/rome-os/rome/issues/4326)) ([f759f1c](https://github.com/rome-os/rome/commit/f759f1c972a3f358602da6a4751f8ab6bbec42de))
* **routines:** listen to a service's event by its source ([#4364](https://github.com/rome-os/rome/issues/4364)) ([a146929](https://github.com/rome-os/rome/commit/a1469291208b74312d681dce624c312c32f0ffb3))
* **routines:** name the account an event routine listens to ([#4176](https://github.com/rome-os/rome/issues/4176)) ([08a083b](https://github.com/rome-os/rome/commit/08a083b41ff620d2d44377d3222a640ae05892ce))
* **system:** show on the approval card which account sends ([#4205](https://github.com/rome-os/rome/issues/4205)) ([cf8ec61](https://github.com/rome-os/rome/commit/cf8ec6144ea14bb3aa9faf6c265d5fdde8ba1ea9))


### Bug Fixes

* **agents:** teach one way to wait for a service's event ([#4367](https://github.com/rome-os/rome/issues/4367)) ([822bc79](https://github.com/rome-os/rome/commit/822bc79dd474c36156d209aeef70c7f7f967435f))
* **system:** keep messages to the guardian where they went after a connect ([#4227](https://github.com/rome-os/rome/issues/4227)) ([5bd7d76](https://github.com/rome-os/rome/commit/5bd7d7656cb4e594a29e5c0557c68aabe5a7abd3))

## [0.11.10](https://github.com/rome-os/rome/compare/app-runtime-v0.11.9...app-runtime-v0.11.10) (2026-12-05)


### Features

* **chat:** update approval cards live instead of polling them ([#3069](https://github.com/rome-os/rome/issues/3069)) ([0e46fd0](https://github.com/rome-os/rome/commit/0e46fd0068bfde1db2807262a23fcd19d14263e6))

## [0.11.9](https://github.com/rome-os/rome/compare/app-runtime-v0.11.8...app-runtime-v0.11.9) (2026-11-30)


### Features

* **app-runtime:** deprecate the channel-message hook and count its uses ([#2904](https://github.com/rome-os/rome/issues/2904)) ([aace30f](https://github.com/rome-os/rome/commit/aace30fa794ddd95857c8f544cbed585691b686c))
* **webchat:** archive idle traces before pruning heavy blocks ([#1364](https://github.com/rome-os/rome/issues/1364)) ([4bfbcd3](https://github.com/rome-os/rome/commit/4bfbcd3ae5d6b7dcdbea92941e2944308026226b))

## [0.11.8](https://github.com/rome-os/rome/compare/app-runtime-v0.11.7...app-runtime-v0.11.8) (2026-11-29)


### Features

* **connections:** expand Feishu app operations and connection access UI ([#2793](https://github.com/rome-os/rome/issues/2793)) ([57d64c2](https://github.com/rome-os/rome/commit/57d64c20f15792cb644fc327c4e201a0880ffa6c))

## [0.11.7](https://github.com/rome-os/rome/compare/app-runtime-v0.11.6...app-runtime-v0.11.7) (2026-11-27)


### ⚠ BREAKING CHANGES

* delete People and its app SDK ports ([#2844](https://github.com/rome-os/rome/issues/2844))
* **core:** stop a bot connect naming the installer guardian ([#2811](https://github.com/rome-os/rome/issues/2811))
* **slack-app:** make the Slack app Rome's only Slack connection ([#2451](https://github.com/rome-os/rome/issues/2451))

### Features

* **agent:** open a session in a connection's chat with its latest messages ([#2445](https://github.com/rome-os/rome/issues/2445)) ([5798d32](https://github.com/rome-os/rome/commit/5798d329bb75b54369ed467b1d5bb9a7fb601868))
* **app-runtime:** let an app list the chats and threads a connected account sees ([#2409](https://github.com/rome-os/rome/issues/2409)) ([7d709ee](https://github.com/rome-os/rome/commit/7d709ee7ac4f2c9e4ad453a4e2618e8196243a54))
* **app-runtime:** let apps ask for the guardian's accounts ([#2794](https://github.com/rome-os/rome/issues/2794)) ([bad4e5a](https://github.com/rome-os/rome/commit/bad4e5aab16760b5d9e9673c46a13ce2c8031c98))
* **app-runtime:** read a Discord chat's history from Discord itself ([#2407](https://github.com/rome-os/rome/issues/2407)) ([390f6f9](https://github.com/rome-os/rome/commit/390f6f96e393cdc84a0fdfecea474f01460d6829))
* **app-runtime:** record a chat settings change as a member's ([#2736](https://github.com/rome-os/rome/issues/2736)) ([37debce](https://github.com/rome-os/rome/commit/37debce25001a76c3913b28ea31536576a6ddaa8))
* **connections:** add Rome's official Discord bot, and let a connection chat start tasks ([#2545](https://github.com/rome-os/rome/issues/2545)) ([40ffd99](https://github.com/rome-os/rome/commit/40ffd998b3ac8ae1b4cb9dbf8cab8ed20524dbd7))
* **connections:** add Rome's own Slack app connection ([#2507](https://github.com/rome-os/rome/issues/2507)) ([93954ec](https://github.com/rome-os/rome/commit/93954ecd641e54c89aae58fc9dc74d0148b3cbab))
* **core:** stop a bot connect naming the installer guardian ([#2811](https://github.com/rome-os/rome/issues/2811)) ([82bb707](https://github.com/rome-os/rome/commit/82bb707cb510c9ee9a61d49d43ae2f67d012e51d))
* delete People and its app SDK ports ([#2844](https://github.com/rome-os/rome/issues/2844)) ([a96c519](https://github.com/rome-os/rome/commit/a96c519f69ceba6fbdf2b26d28cb74057aaab567))
* **participation:** record every Discord and Feishu message, and decide the reply, bot and mention rules in the wake gate ([#2481](https://github.com/rome-os/rome/issues/2481)) ([2be0695](https://github.com/rome-os/rome/commit/2be0695231cd667c1c9fc908cbf77e5b8beaf0fa))
* **slack-app:** make the Slack app Rome's only Slack connection ([#2451](https://github.com/rome-os/rome/issues/2451)) ([015f9ea](https://github.com/rome-os/rome/commit/015f9ea8d87f11fc473b834c1951c32899d16ab9))


### Bug Fixes

* **app-runtime:** deprecate the sentinel log types ([#2788](https://github.com/rome-os/rome/issues/2788)) ([7341545](https://github.com/rome-os/rome/commit/7341545676775742fb86bc896bed898b6fa30c6c))
* **core:** label a sender by their person and role ([#2795](https://github.com/rome-os/rome/issues/2795)) ([28aa8ec](https://github.com/rome-os/rome/commit/28aa8eca5beeb8fc35f0dabccc49c5c606a6a21d))
* restore removed app SDK symbols as deprecated ([#2846](https://github.com/rome-os/rome/issues/2846)) ([8cbb311](https://github.com/rome-os/rome/commit/8cbb3110aadec58e36b4556b346752006718ad34))

## [0.11.6](https://github.com/rome-os/rome/compare/app-runtime-v0.11.5...app-runtime-v0.11.6) (2026-11-19)


### Features

* **app-runtime:** add a Markdown widget component ([#2316](https://github.com/rome-os/rome/issues/2316)) ([78f3467](https://github.com/rome-os/rome/commit/78f3467fab2793d11142b0c939c43cd43a02f34c))
* **app-runtime:** agent cards gain usual ranges, bar charts, callouts, icons and links ([#2335](https://github.com/rome-os/rome/issues/2335)) ([f7827f2](https://github.com/rome-os/rome/commit/f7827f24c31b4142299ffa9d21cb655d660e2d57))
* **connector:** add Freshdesk to the connectable Composio toolkits ([#2375](https://github.com/rome-os/rome/issues/2375)) ([822172c](https://github.com/rome-os/rome/commit/822172c8ec40ed4a4fea909cea65792c2e824ec4))
* **ios:** connect Calendar, synced and read and written live ([#2338](https://github.com/rome-os/rome/issues/2338)) ([4f888c2](https://github.com/rome-os/rome/commit/4f888c2bc8ac978553e513280de01387d9a15871))
* **vault:** require a guardian PIN, checked by the signer, for grants and secret writes ([#2309](https://github.com/rome-os/rome/issues/2309)) ([fd79e29](https://github.com/rome-os/rome/commit/fd79e29e65dc1f909488cec0ebcccd8cf9785dab))

## [0.11.5](https://github.com/rome-os/rome/compare/app-runtime-v0.11.4...app-runtime-v0.11.5) (2026-11-17)


### Features

* **app-runtime:** add a test-only back door that keeps Inbox off the chief of staff's accounts ([#2312](https://github.com/rome-os/rome/issues/2312)) ([fc9e079](https://github.com/rome-os/rome/commit/fc9e0799c67e10267132c05720c5b4f03341493c))
* **app-runtime:** name who said each message an app's hook hears ([#2262](https://github.com/rome-os/rome/issues/2262)) ([3dea170](https://github.com/rome-os/rome/commit/3dea170796ffa88ccda4d8770827f290b9c4b65a))
* basic vault for guardian-entered secrets held by the signer ([#2239](https://github.com/rome-os/rome/issues/2239)) ([6a6fd88](https://github.com/rome-os/rome/commit/6a6fd88106f29f730fc607ade6d3de98a62e6121))
* **concierge:** make a chat thread the reply chain, separate from tasks ([#2285](https://github.com/rome-os/rome/issues/2285)) ([a5bab5d](https://github.com/rome-os/rome/commit/a5bab5d6a354603ec23047ed6b6cd322a1ced0dc))

## [0.11.4](https://github.com/rome-os/rome/compare/app-runtime-v0.11.3...app-runtime-v0.11.4) (2026-11-15)


### Features

* **app-runtime:** an app's card described as data can wait for an answer ([#2125](https://github.com/rome-os/rome/issues/2125)) ([db1fc76](https://github.com/rome-os/rome/commit/db1fc766c67cde539e4ab44ac4b6f38b62a029e8))
* **app-runtime:** describe the ask-user card as data, with inputs and an answer ([#2068](https://github.com/rome-os/rome/issues/2068)) ([4d5c71a](https://github.com/rome-os/rome/commit/4d5c71a63d09e295f988c23c4946c296a4dcccb0))
* **app-runtime:** let an action describe its chat card as data ([#2065](https://github.com/rome-os/rome/issues/2065)) ([dd9d29b](https://github.com/rome-os/rome/commit/dd9d29b2c9e94a04fd83f5725d4937b417ad30a4))
* **app-runtime:** let an app action show its card in the dashboard chat without waiting ([#2038](https://github.com/rome-os/rome/issues/2038)) ([98bca00](https://github.com/rome-os/rome/commit/98bca0038c677c34a26075e557f4f55765df2329))
* **connections:** grant apps bounded Feishu document reads ([#2113](https://github.com/rome-os/rome/issues/2113)) ([8c2f831](https://github.com/rome-os/rome/commit/8c2f831249066b1b0aaa6df6ebf179d0ab1a7acf))

## [0.11.3](https://github.com/rome-os/rome/compare/app-runtime-v0.11.2...app-runtime-v0.11.3) (2026-11-11)


### Features

* **concierge:** group a Concierge chat's messages into chat threads, and renew its session when its setup changes ([#1934](https://github.com/rome-os/rome/issues/1934)) ([7c88832](https://github.com/rome-os/rome/commit/7c88832c4e28a15552e0f12e71be201eb5248439))

## [0.11.2](https://github.com/rome-os/rome/compare/app-runtime-v0.11.1...app-runtime-v0.11.2) (2026-11-08)


### Features

* **app-runtime:** report a failed turn's provider error on the turn-finished event ([#1725](https://github.com/rome-os/rome/issues/1725)) ([c495179](https://github.com/rome-os/rome/commit/c495179439387780cf64c4a6b00996543b1ea74f))
* **core:** give each dashboard person their own private Concierge ([#1759](https://github.com/rome-os/rome/issues/1759)) ([dc96ade](https://github.com/rome-os/rome/commit/dc96adea5f5db5aa3812a436bbae880b68ac1c2c))
* **core:** hand the Cloud signup survey to the Concierge, add a Concierge connect card, remove welcome-to-rome ([#1846](https://github.com/rome-os/rome/issues/1846)) ([e378eec](https://github.com/rome-os/rome/commit/e378eec1606f92ac34a1f2c968ef6d494af97875))


### Performance Improvements

* **core:** register cached app actions without importing them at boot ([#1799](https://github.com/rome-os/rome/issues/1799)) ([657ea2f](https://github.com/rome-os/rome/commit/657ea2fb08f406425a5bb615c280999d487e88b4))

## [0.11.1](https://github.com/rome-os/rome/compare/app-runtime-v0.11.0...app-runtime-v0.11.1) (2026-11-05)


### Features

* stop streaming replies to external platforms ([#1729](https://github.com/rome-os/rome/issues/1729)) ([ddc8d64](https://github.com/rome-os/rome/commit/ddc8d645de1315569671922f9162e17da717ff9b))

## [0.11.0](https://github.com/rome-os/rome/compare/app-runtime-v0.10.0...app-runtime-v0.11.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **app-runtime:** Sent.message is optional.
* **app-runtime:** remove recordOutboundMessage; apps send through the host's chats ([#1677](https://github.com/rome-os/rome/issues/1677))

### Features

* **app-runtime:** leave Sent.message out when Rome cannot read the send back ([#1690](https://github.com/rome-os/rome/issues/1690)) ([6576d1e](https://github.com/rome-os/rome/commit/6576d1e2f8af2efc991f3f26c21077c7b89ef6e3))
* **app-runtime:** name a send refusal SendRefused ([0ca19c0](https://github.com/rome-os/rome/commit/0ca19c04a190eeb8c2ce1c4aca08945383881805))
* **app-runtime:** refuse a reply where the platform cannot quote, and quote natively on Discord ([#1680](https://github.com/rome-os/rome/issues/1680)) ([167a416](https://github.com/rome-os/rome/commit/167a41608332b76bd4319f7c01671bdfb29af712))
* **app-runtime:** remove recordOutboundMessage; apps send through the host's chats ([#1677](https://github.com/rome-os/rome/issues/1677)) ([15fe07d](https://github.com/rome-os/rome/commit/15fe07d1c5d7423b5058eb74afd42eddeaf7916f))
* **connections:** send an approval card as its plain text where it cannot be drawn ([#1682](https://github.com/rome-os/rome/issues/1682)) ([523d9b0](https://github.com/rome-os/rome/commit/523d9b0fbeb8fb909b7520919ed8b9af66a67217))


### Bug Fixes

* **app-runtime:** refuse a send whose attachment the platform cannot carry, as attachment_unsupported, before anything goes out ([0ca19c0](https://github.com/rome-os/rome/commit/0ca19c04a190eeb8c2ce1c4aca08945383881805))
* **app-runtime:** send `text` in place of the text parts on every platform when it says anything ([0ca19c0](https://github.com/rome-os/rome/commit/0ca19c04a190eeb8c2ce1c4aca08945383881805))
* **web:** distinguish automated chat messages ([#1620](https://github.com/rome-os/rome/issues/1620)) ([cd6d139](https://github.com/rome-os/rome/commit/cd6d139335cbcddb1ec8a96f7d8f62e227243b83))

## [0.10.0](https://github.com/rome-os/rome/compare/app-runtime-v0.9.6...app-runtime-v0.10.0) (2026-11-03)


### ⚠ BREAKING CHANGES

* remove chat handoff and its handback approval ([#1645](https://github.com/rome-os/rome/issues/1645))

### Features

* let apps read and write the chats their sessions stand in through Chats ([#1632](https://github.com/rome-os/rome/issues/1632)) ([844e8a8](https://github.com/rome-os/rome/commit/844e8a814a74c172437c88d17af141330dc7f59a))
* refuse a send a channel cannot deliver in full ([#1622](https://github.com/rome-os/rome/issues/1622)) ([24088ae](https://github.com/rome-os/rome/commit/24088ae2e65f1f0c1378a1bbc0a972361d500a7b))
* remove chat handoff and its handback approval ([#1645](https://github.com/rome-os/rome/issues/1645)) ([001214b](https://github.com/rome-os/rome/commit/001214b9ccbbfa5e6e2dcc0f933d2246d610ca25))

## [0.9.6](https://github.com/rome-os/rome/compare/app-runtime-v0.9.5...app-runtime-v0.9.6) (2026-11-02)


### Features

* **app-runtime:** add the chats subpath for sending by Chats refs ([#1605](https://github.com/rome-os/rome/issues/1605)) ([c36a3a7](https://github.com/rome-os/rome/commit/c36a3a704976b495e89cfe6f459e6295f7119d8f))

## [0.9.5](https://github.com/rome-os/rome/compare/app-runtime-v0.9.4...app-runtime-v0.9.5) (2026-10-29)


### Features

* **chats:** record every inbound message before the wake decides ([#1502](https://github.com/rome-os/rome/issues/1502)) ([4a91a0c](https://github.com/rome-os/rome/commit/4a91a0c865955af009c1831d4c338f2eefeb3c51))

## [0.9.4](https://github.com/rome-os/rome/compare/app-runtime-v0.9.3...app-runtime-v0.9.4) (2026-10-28)


### Features

* **app-runtime:** name accounts in person mapping and sentinel entries ([#1472](https://github.com/rome-os/rome/issues/1472)) ([20afa03](https://github.com/rome-os/rome/commit/20afa039f68d3ced3e4541d72fa6c8caf1d68421))

## [0.9.3](https://github.com/rome-os/rome/compare/app-runtime-v0.9.2...app-runtime-v0.9.3) (2026-10-27)


### Features

* **core:** key People links by platform ([#1459](https://github.com/rome-os/rome/issues/1459)) ([93401a8](https://github.com/rome-os/rome/commit/93401a8cb659d4d75d8889b1929d3abb7090298a))

## [0.9.2](https://github.com/rome-os/rome/compare/app-runtime-v0.9.1...app-runtime-v0.9.2) (2026-10-27)


### Features

* **chat:** close the composer while a card is the only way to answer ([#1275](https://github.com/rome-os/rome/issues/1275)) ([dbd1fea](https://github.com/rome-os/rome/commit/dbd1feae47b3196286cc4f6831c89694b9a1c518))

## [0.9.1](https://github.com/rome-os/rome/compare/app-runtime-v0.9.0...app-runtime-v0.9.1) (2026-10-27)


### Features

* **app-runtime:** name Rome's accounts by platform and id ([#1415](https://github.com/rome-os/rome/issues/1415)) ([65c7e1a](https://github.com/rome-os/rome/commit/65c7e1a2d8ef998bdd99ba7fe05a73ca9dde81d9))

## [0.9.0](https://github.com/rome-os/rome/compare/app-runtime-v0.8.2...app-runtime-v0.9.0) (2026-10-26)


### ⚠ BREAKING CHANGES

* **app-runtime:** add restricted connection access

### Features

* **app-runtime:** add restricted connection access ([d90d3e4](https://github.com/rome-os/rome/commit/d90d3e4f7a007d96ae172200bda270d5d9f58e51))
* **core:** let an open chat change its model and tell a new thread what it missed ([#1377](https://github.com/rome-os/rome/issues/1377)) ([b278aa9](https://github.com/rome-os/rome/commit/b278aa9839379619f0bc2ab76feb5c110bcd87c0))

## [0.8.2](https://github.com/rome-os/rome/compare/app-runtime-v0.8.1...app-runtime-v0.8.2) (2026-10-24)


### Features

* **core:** subscribe to an event's source when defer waits on it ([#1315](https://github.com/rome-os/rome/issues/1315)) ([55cfac3](https://github.com/rome-os/rome/commit/55cfac3eb4155b4826f3078f9aa9a820258b41f3))

## [0.8.1](https://github.com/rome-os/rome/compare/app-runtime-v0.8.0...app-runtime-v0.8.1) (2026-10-23)


### Features

* **core:** let defer wake a session when an event arrives ([#1285](https://github.com/rome-os/rome/issues/1285)) ([174a3bc](https://github.com/rome-os/rome/commit/174a3bc519d7ada7095c4667bde6970072f72362))
* let a new chat work in a folder on a connected device ([#1267](https://github.com/rome-os/rome/issues/1267)) ([c327426](https://github.com/rome-os/rome/commit/c3274267262499ebb2a8a9354b962e74c6a00c36))

## [0.8.0](https://github.com/rome-os/rome/compare/app-runtime-v0.7.9...app-runtime-v0.8.0) (2026-10-21)


### ⚠ BREAKING CHANGES

* **app-runtime:** name the chat id chatId on refs, messages, queries and receipts ([#1206](https://github.com/rome-os/rome/issues/1206))

### Features

* **app-runtime:** name a channel's platform, and send to any account by its id ([#1203](https://github.com/rome-os/rome/issues/1203)) ([52f84af](https://github.com/rome-os/rome/commit/52f84af097ee9aace8a2bdccfdbe978f47dab0a7))
* **app-runtime:** name a chat's connection kind, and say connection kind across core ([#1214](https://github.com/rome-os/rome/issues/1214)) ([a533d3a](https://github.com/rome-os/rome/commit/a533d3a534f55112a6609bf73bdd39f51578b512))
* **app-runtime:** name chat services chatSettings and chats, keep old names as deprecated aliases ([#1194](https://github.com/rome-os/rome/issues/1194)) ([c585a25](https://github.com/rome-os/rome/commit/c585a25e3f55382b4a51bdc8d6a953ba589a1eb2))
* **app-runtime:** name the chat id chatId on refs, messages, queries and receipts ([#1206](https://github.com/rome-os/rome/issues/1206)) ([c42b46b](https://github.com/rome-os/rome/commit/c42b46baed7780f12141aaa16a838ac28e9e50be))

## [0.7.9](https://github.com/rome-os/rome/compare/app-runtime-v0.7.8...app-runtime-v0.7.9) (2026-10-21)


### Features

* **app-runtime:** name chat types Chat, keep Conversation names as deprecated aliases ([#1189](https://github.com/rome-os/rome/issues/1189)) ([3766b63](https://github.com/rome-os/rome/commit/3766b63e12f8c1c0e93ebfde3d5b01d8cd353e70))

## [0.7.8](https://github.com/rome-os/rome/compare/app-runtime-v0.7.7...app-runtime-v0.7.8) (2026-10-21)


### Features

* **connector:** add Shopify and Otter.ai to the connectable toolkits ([#1169](https://github.com/rome-os/rome/issues/1169)) ([0441336](https://github.com/rome-os/rome/commit/0441336425f019158603908cf66000230e040b76))

## [0.7.7](https://github.com/rome-os/rome/compare/app-runtime-v0.7.6...app-runtime-v0.7.7) (2026-10-20)


### Features

* **app-runtime:** say account and agent, not linked agent, bot or channel ([#1157](https://github.com/rome-os/rome/issues/1157)) ([e5f9464](https://github.com/rome-os/rome/commit/e5f94640c7c206c0296da76295fe4aa03e4ab30c))

## [0.7.6](https://github.com/rome-os/rome/compare/app-runtime-v0.7.5...app-runtime-v0.7.6) (2026-10-19)


### Features

* **app-runtime:** stream a guardian's Telegram reply as the agent writes it ([#1145](https://github.com/rome-os/rome/issues/1145)) ([b2bc593](https://github.com/rome-os/rome/commit/b2bc5937569b5c5ab986743faf406e3fa1464201))

## [0.7.5](https://github.com/rome-os/rome/compare/app-runtime-v0.7.4...app-runtime-v0.7.5) (2026-10-16)


### Features

* **app-runtime:** answer as an account's linked agent, and keep an unlinked account silent ([#1101](https://github.com/rome-os/rome/issues/1101)) ([bae6b6f](https://github.com/rome-os/rome/commit/bae6b6fb1389c05a53611736747151875fffbc03))

## [0.7.4](https://github.com/rome-os/rome/compare/app-runtime-v0.7.3...app-runtime-v0.7.4) (2026-10-16)


### Features

* **core:** add another account of a service ([#1067](https://github.com/rome-os/rome/issues/1067)) ([01e41c6](https://github.com/rome-os/rome/commit/01e41c62774f6447227f40010f5139fc20cf46d6))

## [0.7.3](https://github.com/rome-os/rome/compare/app-runtime-v0.7.2...app-runtime-v0.7.3) (2026-10-11)


### Bug Fixes

* **app-runtime:** type favor consent results as always carrying their request ([#894](https://github.com/rome-os/rome/issues/894)) ([e8c97fe](https://github.com/rome-os/rome/commit/e8c97feba4ad9409e610e17d60a6d1e7b8bf86d7))

## [0.7.2](https://github.com/rome-os/rome/compare/app-runtime-v0.7.1...app-runtime-v0.7.2) (2026-10-10)


### Features

* **routines:** auto-enable a routine the guardian explicitly asked for ([#872](https://github.com/rome-os/rome/issues/872)) ([f52d3a5](https://github.com/rome-os/rome/commit/f52d3a506da17596dd6103ed88c9d9993d5734ac))

## [0.7.1](https://github.com/rome-os/rome/compare/app-runtime-v0.7.0...app-runtime-v0.7.1) (2026-10-10)


### Features

* **web:** link saved routine cards to their run history ([#870](https://github.com/rome-os/rome/issues/870)) ([79c7990](https://github.com/rome-os/rome/commit/79c7990b6e6c03122e16c9572a30cd1e8d08eefd))

## [0.7.0](https://github.com/rome-os/rome/compare/app-runtime-v0.6.7...app-runtime-v0.7.0) (2026-10-10)


### ⚠ BREAKING CHANGES

* **app-runtime:** retire the Talk names and the multi-Connection channel options ([#772](https://github.com/rome-os/rome/issues/772))
* **app-runtime:** `TalkRouter`, `Talk`, `TalkFeatureMap`, `TalkFeatureName`, `TalkHistory`, `TalkDirectory`, `InboundMessage`, `Attachment.data`, `WHATSAPP_UNKNOWN_SENDER` and `ChannelMessageHookDeps.talkRouter` are removed from `@rome-os/app-runtime`, and app actions no longer receive `deps.talkRouter`. Through the 0.7 release, an action or a channel-message hook that reads `deps.talkRouter` gets an error naming its replacement. Migrate an action to `deps.channelsService` (`ChannelsService`). `talkRouter.list()` becomes `channelsService.list()`, which names each channel with its `connectionIds`. `talkRouter.send(connectionId, conversationId, message)` becomes `channelsService.send(channel, conversationId, message, { connectionId })`, and the `connectionId` is needed only when several Connections back the channel. `talkRouter.feature(id, "history").query(input)` becomes `channelsService.query(channel, { conversationId, since, limit })`, newest first. A hook drops `deps.talkRouter`, hears through `channel.inbound.subscribe` and answers through `channel.send`. `InboundMessage` becomes `ChannelMessage`, which adds the required `channel` and `direction` fields. A WhatsApp group line with no recorded sender carries `senderId: ""` instead of `"whatsapp:unknown"`, and the People API's `sender.id` for such a line is `null` instead of `"whatsapp:unknown"`.
* **app-runtime:** `ChannelMessageHook.registerConnection` is removed, and the host no longer calls a channel-message hook on each Talk unlock. Migrate a hook by subscribing in `register()` through `deps.channels` (typed `ChannelMessageHookDeps`): for each channel whose `inbound` is not null, call `channel.inbound.subscribe(handler)`, where each event carries its conversation's `ConversationRef` in `event.ref`. The host calls `register()` once per activation and again only after `unregister()`, so a hook must handle `register → unregister → register`. A hook that still defines `registerConnection` gets a warning when it loads. The `interactions` Talk feature is removed: `TalkFeatureMap.interactions`, `TalkInteractions`, `ConversationInteraction` and `ConversationPresentation`. No channel implemented it.

### Features

* **app-runtime:** add a name-keyed channels service for app actions and deprecate TalkRouter ([#572](https://github.com/rome-os/rome/issues/572)) ([66ec9b2](https://github.com/rome-os/rome/commit/66ec9b2516d23ca8d163403a3479f6b3889a8758))
* **app-runtime:** add an app-started hook and schedule Dream from it ([#692](https://github.com/rome-os/rome/issues/692)) ([5f1b7c5](https://github.com/rome-os/rome/commit/5f1b7c5d9ba2de873150ca735cc3929dd09936c2))
* **app-runtime:** add ChannelMessage and give every message store one query ([#561](https://github.com/rome-os/rome/issues/561)) ([48f0fd0](https://github.com/rome-os/rome/commit/48f0fd0b33d56e42033b02a3def915063455f9a1))
* **app-runtime:** deprecate ChannelsService.history in favour of query ([#763](https://github.com/rome-os/rome/issues/763)) ([6667901](https://github.com/rome-os/rome/commit/6667901cfe6e535eb656ddfe7140f1c461dcf608))
* **app-runtime:** flag failed tool results the same way on every provider ([#564](https://github.com/rome-os/rome/issues/564)) ([6b8b9b9](https://github.com/rome-os/rome/commit/6b8b9b96742044ec264f4aa3be83d4d513ee4c53))
* **app-runtime:** hear channels in the channel-message hook ([#543](https://github.com/rome-os/rome/issues/543)) ([eddb311](https://github.com/rome-os/rome/commit/eddb3118366a76e283e3c819662f2229793b537c))
* **app-runtime:** name stream items AgentEvent and add MessagePart.blockId ([#602](https://github.com/rome-os/rome/issues/602)) ([aa0d58c](https://github.com/rome-os/rome/commit/aa0d58c2c9ba79c069171fd5fb61050c8fbac198))
* **app-runtime:** name the channel ports in channel vocabulary, deprecate the Talk names ([#750](https://github.com/rome-os/rome/issues/750)) ([46808bb](https://github.com/rome-os/rome/commit/46808bba8efe194b0c347cf6007ba5750ab086ca))
* **app-runtime:** read history through each channel's messages query ([#568](https://github.com/rome-os/rome/issues/568)) ([a63df8f](https://github.com/rome-os/rome/commit/a63df8f5bfd945a21345cf620a72092076206f26))
* **app-runtime:** remove registerConnection and the interactions Talk feature ([#556](https://github.com/rome-os/rome/issues/556)) ([836b137](https://github.com/rome-os/rome/commit/836b137aa619dafcfcb3b68d0913c24eff2d6352))
* **app-runtime:** remove TalkRouter, Talk and InboundMessage from the SDK ([#579](https://github.com/rome-os/rome/issues/579)) ([b8db82e](https://github.com/rome-os/rome/commit/b8db82e2a8f156ccd02237a6b47753016f1e1c07))
* **app-runtime:** resolve Rome credit funding ([#648](https://github.com/rome-os/rome/issues/648)) ([40552fb](https://github.com/rome-os/rome/commit/40552fbdc5055a4393fcb8936c02e2425f17fa39))
* **app-runtime:** retire the Talk names and the multi-Connection channel options ([#772](https://github.com/rome-os/rome/issues/772)) ([f3a3661](https://github.com/rome-os/rome/commit/f3a3661e0945f32d0f9530c94207939305e4b03f))
* **app-runtime:** stream reasoning, tool input, and command output with block ids ([#593](https://github.com/rome-os/rome/issues/593)) ([69cce01](https://github.com/rome-os/rome/commit/69cce014648f13c9e05a2a497bb86b14d0941402))
* **app-runtime:** type the channel-message hook's deps and show typing on the send port ([#555](https://github.com/rome-os/rome/issues/555)) ([ef523c4](https://github.com/rome-os/rome/commit/ef523c4659149e2711744deb04ec42c3be339907))
* **app-runtime:** unify stop reason, reasoning tokens, and error codes across providers ([#563](https://github.com/rome-os/rome/issues/563)) ([3e8c862](https://github.com/rome-os/rome/commit/3e8c8623ebc404088e1e982d205eb16d60db7f96))


### Bug Fixes

* **app-runtime:** let strict action schemas run under routines ([#688](https://github.com/rome-os/rome/issues/688)) ([fab15be](https://github.com/rome-os/rome/commit/fab15be6f8d6ebd576e209fbcc10408deb529890))
* **core:** resolve AgentEvent follow-up findings ([#635](https://github.com/rome-os/rome/issues/635)) ([2ae5ce3](https://github.com/rome-os/rome/commit/2ae5ce3832fb12d9c098163807573fa0f3928271))
* **favors:** reject bare-key displayFields pointers at load time ([#609](https://github.com/rome-os/rome/issues/609)) ([3befd83](https://github.com/rome-os/rome/commit/3befd83ce018e36ec65d8fca5c66a069f984ba48))

## [0.6.7](https://github.com/rome-os/rome/compare/app-runtime-v0.6.6...app-runtime-v0.6.7) (2026-09-25)


### Features

* **app-runtime:** add explicit action visibility ([#451](https://github.com/rome-os/rome/issues/451)) ([768a205](https://github.com/rome-os/rome/commit/768a205e63ae3186d98cd51b7429ad7609a264b7))

## [0.6.6](https://github.com/rome-os/rome/compare/app-runtime-v0.6.5...app-runtime-v0.6.6) (2026-09-17)


### Features

* unify channel pairing with Activity approvals ([#298](https://github.com/rome-os/rome/issues/298)) ([78b085a](https://github.com/rome-os/rome/commit/78b085a86145d791db425fcb26658de7f6c3198f))

## [0.6.5](https://github.com/rome-os/rome/compare/app-runtime-v0.6.4...app-runtime-v0.6.5) (2026-09-15)


### Features

* **onboarding:** collapse cloud setup into the welcome conversation ([#222](https://github.com/rome-os/rome/issues/222)) ([00c96f7](https://github.com/rome-os/rome/commit/00c96f714d753ebe9cfb079d888d72daf04b8da5))

## [0.6.4](https://github.com/rome-os/rome/compare/app-runtime-v0.6.3...app-runtime-v0.6.4) (2026-09-03)


### Features

* **chat:** add a universal stop command ([#168](https://github.com/rome-os/rome/issues/168)) ([6c33dad](https://github.com/rome-os/rome/commit/6c33dad63f60e6f33ff2d9c5819f2390cf035eff))
* **people:** send a message to a person ([#208](https://github.com/rome-os/rome/issues/208)) ([2ecc85e](https://github.com/rome-os/rome/commit/2ecc85efb7bce8e7b23a8148c3241168511c139b))

## [0.6.3](https://github.com/rome-os/rome/compare/app-runtime-v0.6.2...app-runtime-v0.6.3) (2026-09-01)


### Features

* add streaming input to WebChat ([#121](https://github.com/rome-os/rome/issues/121)) ([f99eb96](https://github.com/rome-os/rome/commit/f99eb96cf28d1e6ba82be0c8b959f4947dd63ffb))
* **core:** use provider-native output schemas ([#164](https://github.com/rome-os/rome/issues/164)) ([9da1e18](https://github.com/rome-os/rome/commit/9da1e1840fcee42b95fa9e5cd439731b51f11c60))

## [0.6.2](https://github.com/rome-os/rome/compare/app-runtime-v0.6.1...app-runtime-v0.6.2) (2026-08-29)


### Features

* add Store Remix entry without installing source apps ([#90](https://github.com/rome-os/rome/issues/90)) ([bddf60f](https://github.com/rome-os/rome/commit/bddf60f9f5d523fea6c4e75cf144c0cc0071f365))

## [0.6.1](https://github.com/rome-os/rome/compare/app-runtime-v0.6.0...app-runtime-v0.6.1) (2026-08-28)


### Features

* add app keys for guardian-entered app credentials ([#91](https://github.com/rome-os/rome/issues/91)) ([3576f96](https://github.com/rome-os/rome/commit/3576f9689b04279bb938647c07be1c093d7267be))

## [0.6.0](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.10...app-runtime-v0.6.0) (2026-08-15)


### ⚠ BREAKING CHANGES

* **app-runtime:** close the approval lifecycle union across the SDK, core and the dashboard ([#2159](https://github.com/amantru/rome-internal/issues/2159))

### Features

* **app-runtime:** close the approval lifecycle union across the SDK, core and the dashboard ([#2159](https://github.com/amantru/rome-internal/issues/2159)) ([a9bf641](https://github.com/amantru/rome-internal/commit/a9bf641c8d8c44a543d4cdb777f34c2fc4190910))

## [0.5.10](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.9...app-runtime-v0.5.10) (2026-07-29)


### Features

* **system:** generate_image action via a provider-neutral image generation capability (Codex first) ([#1697](https://github.com/amantru/rome-internal/issues/1697)) ([e63901b](https://github.com/amantru/rome-internal/commit/e63901b5d1b99bdc00072818915cc88b3fd200c4))

## [0.5.9](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.8...app-runtime-v0.5.9) (2026-07-20)


### Features

* **agents:** support configurable reasoning effort ([#1746](https://github.com/amantru/rome-internal/issues/1746)) ([146f7b6](https://github.com/amantru/rome-internal/commit/146f7b658bbb3bef995825b784460c8bc50eb1d7))

## [0.5.8](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.7...app-runtime-v0.5.8) (2026-07-15)


### Bug Fixes

* **sdk:** restore pending SDK release tracking ([#1661](https://github.com/amantru/rome-internal/issues/1661)) ([3b1ecf9](https://github.com/amantru/rome-internal/commit/3b1ecf98b937671eec012b15c37533c5252eb3d2))

## [0.5.7](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.6...app-runtime-v0.5.7) (2026-07-13)


### Bug Fixes

* **webchat:** fork side chats from selected turn ([#1558](https://github.com/amantru/rome-internal/issues/1558)) ([e4c0f65](https://github.com/amantru/rome-internal/commit/e4c0f65ef80f27101cba805394597aac28e0a7c5))

## [0.5.6](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.5...app-runtime-v0.5.6) (2026-07-12)


### Features

* add exact fork mode for forked runs alongside the isolated default ([#1497](https://github.com/amantru/rome-internal/issues/1497)) ([45198bd](https://github.com/amantru/rome-internal/commit/45198bd9705f98b5aa64b97a4a83f6014e944e39))

## [0.5.5](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.4...app-runtime-v0.5.5) (2026-07-11)


### Features

* record forked runs as fork-type sessions visible at /sessions ([#1493](https://github.com/amantru/rome-internal/issues/1493)) ([67e1374](https://github.com/amantru/rome-internal/commit/67e1374cc2d408feacf1570b6702cf51a39a12c5))

## [0.5.4](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.3...app-runtime-v0.5.4) (2026-07-07)


### Features

* reusable Rome Cloud visitor sign-in for apps ([#1391](https://github.com/amantru/rome-internal/issues/1391)) ([bd7acb4](https://github.com/amantru/rome-internal/commit/bd7acb467ed5cf08dd9bd486965cc7940c2629e9))

## [0.5.3](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.2...app-runtime-v0.5.3) (2026-07-07)


### Features

* host-resolved caller identity for apps (request.caller + useCaller) ([#1370](https://github.com/amantru/rome-internal/issues/1370)) ([d0b03ec](https://github.com/amantru/rome-internal/commit/d0b03ec1451a806fd8c68c231e8872e455ad5d62))

## [0.5.2](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.1...app-runtime-v0.5.2) (2026-07-05)


### Features

* **routines:** app-managed routines resist user deletion, auto-attributed by the runtime ([#1335](https://github.com/amantru/rome-internal/issues/1335)) ([6a25ae2](https://github.com/amantru/rome-internal/commit/6a25ae25a123b4d129e73e57631acaea61508a97))

## [0.5.1](https://github.com/amantru/rome-internal/compare/app-runtime-v0.5.0...app-runtime-v0.5.1) (2026-07-03)


### Bug Fixes

* **favors:** return app payers to the requesting app page, not the guardian dashboard ([#1324](https://github.com/amantru/rome-internal/issues/1324)) ([90e6d01](https://github.com/amantru/rome-internal/commit/90e6d01c522f997c2255e398f7b11b8c0f9b7720))

## [0.5.0](https://github.com/amantru/rome-internal/compare/app-runtime-v0.4.0...app-runtime-v0.5.0) (2026-07-01)


### ⚠ BREAKING CHANGES

* **app-runtime:** keep SDK barrel browser-safe; move CDP client to /browser subpath ([#985](https://github.com/amantru/rome-internal/issues/985))
* drop workflow combinators + interpreter from the SDK ([#905](https://github.com/amantru/rome-internal/issues/905))
* make ActionResult a status-discriminated union ([#814](https://github.com/amantru/rome-internal/issues/814))
* hide IPC/worker transport from app authors (RFC 030) ([#773](https://github.com/amantru/rome-internal/issues/773))
* **apps:** unify suspendable actions + inline components into one pendingInteraction ([#740](https://github.com/amantru/rome-internal/issues/740))

### Features

* **actions:** suspendable actions — hand a turn off to an app surface ([#716](https://github.com/amantru/rome-internal/issues/716)) ([7de3129](https://github.com/amantru/rome-internal/commit/7de3129162b5c4546d6e38f0d5db1094249d644e))
* app runtime sdk 0.3.1 ([#1161](https://github.com/amantru/rome-internal/issues/1161)) ([dcfea4f](https://github.com/amantru/rome-internal/commit/dcfea4f85ed4b84c6ae83d2b4fbd6a98fdada96a))
* **app-runtime:** host workflow engine in SDK, apps import buildWorkflow() ([#902](https://github.com/amantru/rome-internal/issues/902)) ([516200a](https://github.com/amantru/rome-internal/commit/516200a133948ed2c051a619566acb5643486a1b))
* **apps:** deliver chat session to widgets via global-params channel, not URL query ([#1179](https://github.com/amantru/rome-internal/issues/1179)) ([828746b](https://github.com/amantru/rome-internal/commit/828746b81785609fddf51d04780cc3268954e65b))
* **apps:** inline app components — render app-defined components in webchat ([#729](https://github.com/amantru/rome-internal/issues/729)) ([cf3dac1](https://github.com/amantru/rome-internal/commit/cf3dac1dfb4f0cbf8e3162f18274da289fce8d8e))
* **apps:** unify suspendable actions + inline components into one pendingInteraction ([#740](https://github.com/amantru/rome-internal/issues/740)) ([29cf797](https://github.com/amantru/rome-internal/commit/29cf797b3c5eae1344c55710bb240884c8ef489f))
* **apps:** WebSocket support for app API handlers (RFC 030) ([#1159](https://github.com/amantru/rome-internal/issues/1159)) ([4210976](https://github.com/amantru/rome-internal/commit/421097611cfa501ffe4113b2690416814ac8115a))
* **channels:** add Feishu/Lark channel adapter ([#1219](https://github.com/amantru/rome-internal/issues/1219)) ([7b9195f](https://github.com/amantru/rome-internal/commit/7b9195fc8e07397de7b03d4b3205301730f4705d))
* **channels:** per-channel agent routing for Discord ([#676](https://github.com/amantru/rome-internal/issues/676)) ([7e65a12](https://github.com/amantru/rome-internal/commit/7e65a12c0c67183eff8c482ea7a80753361f914c))
* **connectors:** fold catalog into app description; map connector_proxy hosts ([#989](https://github.com/amantru/rome-internal/issues/989)) ([b640c7e](https://github.com/amantru/rome-internal/commit/b640c7edaaec991c8770c675ed67fac493067562))
* **core:** defer — agent self-wakeup to continue a thread later (RFC 035) ([#1156](https://github.com/amantru/rome-internal/issues/1156)) ([8633702](https://github.com/amantru/rome-internal/commit/8633702d525f77133a7e5f8631e4dc2ddc2fee91))
* **core:** fall back from exhausted Codex quota to Claude on auto turns ([#1139](https://github.com/amantru/rome-internal/issues/1139)) ([b6cdfbb](https://github.com/amantru/rome-internal/commit/b6cdfbb0cd9316b282cb876ef2c057c9ab565602))
* **core:** guardian onboarding notice when no AI tool is configured ([#841](https://github.com/amantru/rome-internal/issues/841)) ([7b37696](https://github.com/amantru/rome-internal/commit/7b3769655cd323df3b0afb5737508ad93345d306))
* drop workflow combinators + interpreter from the SDK ([#905](https://github.com/amantru/rome-internal/issues/905)) ([e766e2a](https://github.com/amantru/rome-internal/commit/e766e2ac810cb0c58a57d40dd0cd3ad9d1bf5b2f))
* **events:** capture event payload schema in the event catalog ([#751](https://github.com/amantru/rome-internal/issues/751)) ([3733995](https://github.com/amantru/rome-internal/commit/3733995b71d451548a19761d3e790ef135ec7cc0))
* hide IPC/worker transport from app authors (RFC 030) ([#773](https://github.com/amantru/rome-internal/issues/773)) ([2948e11](https://github.com/amantru/rome-internal/commit/2948e119cfc10671c29dbe2e8aacff9346e4a81c))
* **inbox:** make Discord channel-control cue capability-aware ([#824](https://github.com/amantru/rome-internal/issues/824)) ([37698c4](https://github.com/amantru/rome-internal/commit/37698c4aaca17f6110f4dced0ff04fb574ca1b00))
* interactive summon + typed Workflow Studio pipeline ([#844](https://github.com/amantru/rome-internal/issues/844)) ([b99cc8e](https://github.com/amantru/rome-internal/commit/b99cc8e2933c0070603eee89812bd7c8b1c01a8d))
* make ActionResult a status-discriminated union ([#814](https://github.com/amantru/rome-internal/issues/814)) ([a5a0010](https://github.com/amantru/rome-internal/commit/a5a00108d3f17e13decddb143545bed626f423e8))
* manual routine triggers ([#1241](https://github.com/amantru/rome-internal/issues/1241)) ([195da54](https://github.com/amantru/rome-internal/commit/195da54b1fe945b4ec6cb0230509ca267c9465c7))
* render routine cards from the action's own preview(), not agent prose ([#876](https://github.com/amantru/rome-internal/issues/876)) ([fe3ed78](https://github.com/amantru/rome-internal/commit/fe3ed78ac6caf8dd907b29c2b79c6d12b29d11c9))
* **routines:** add optional unique `key` for dedup; give briefing routines human names ([#1233](https://github.com/amantru/rome-internal/issues/1233)) ([95de845](https://github.com/amantru/rome-internal/commit/95de84528a33eed0f12e2a245ddb976b48ba4361))
* **routines:** floating vs fixed timezone binding for schedules (RFC 034) ([#1140](https://github.com/amantru/rome-internal/issues/1140)) ([69aa296](https://github.com/amantru/rome-internal/commit/69aa2966012e0a705af9e458628d2ae7f550b3db))
* simplify workflow creation — single skill, connector catalog, build-first ([#983](https://github.com/amantru/rome-internal/issues/983)) ([3d977ff](https://github.com/amantru/rome-internal/commit/3d977ff33e41e184af9094c16a793a8459761ae8))
* **system:** generic show_app action ([#868](https://github.com/amantru/rome-internal/issues/868)) ([41e4838](https://github.com/amantru/rome-internal/commit/41e483881a5495eafb9c7ad22f099ce37a02a809))
* turn-middleware onion + welcome-to-rome onboarding (RFC 034) ([#1027](https://github.com/amantru/rome-internal/issues/1027)) ([ec79ba3](https://github.com/amantru/rome-internal/commit/ec79ba3ad99d0ff2944f35553c1e43b5dcfa95bc))
* update version of app-web-sdk ([#785](https://github.com/amantru/rome-internal/issues/785)) ([1e5822b](https://github.com/amantru/rome-internal/commit/1e5822b4a2eb3393b306f5e28d5169b9743e3346))
* **webchat:** keep in-turn narration text in the transcript ([#1006](https://github.com/amantru/rome-internal/issues/1006)) ([1989d62](https://github.com/amantru/rome-internal/commit/1989d62f17fa04cd91fbc965fbcad0a57caeb0e6))
* **workflow-studio:** fire-and-forget workflow_preview widget ([#867](https://github.com/amantru/rome-internal/issues/867)) ([998cd3f](https://github.com/amantru/rome-internal/commit/998cd3fa0e1cd08694efa34ae763506bfefe23d4))


### Bug Fixes

* **app-runtime:** keep SDK barrel browser-safe; move CDP client to /browser subpath ([#985](https://github.com/amantru/rome-internal/issues/985)) ([858c10a](https://github.com/amantru/rome-internal/commit/858c10a62539264d63300f363a78b3b32d0c580f))

## [0.4.0](https://github.com/amantru/rome-internal/compare/app-runtime-v0.3.4...app-runtime-v0.4.0) (2026-06-30)


### ⚠ BREAKING CHANGES

* favor pricing now lives on action configs, and favor requests use action names instead of priced action IDs ([#1279](https://github.com/amantru/rome-internal/issues/1279)) ([30ca5dc](https://github.com/amantru/rome-internal/commit/30ca5dceca396a27ce0ecbc1f03eceba28ea3c9c))


### Features

* move favor pricing onto actions ([#1279](https://github.com/amantru/rome-internal/issues/1279)) ([30ca5dc](https://github.com/amantru/rome-internal/commit/30ca5dceca396a27ce0ecbc1f03eceba28ea3c9c))

## [0.3.4](https://github.com/amantru/rome-internal/compare/app-runtime-v0.3.3...app-runtime-v0.3.4) (2026-06-29)


### Features

* manual routine triggers ([#1241](https://github.com/amantru/rome-internal/issues/1241)) ([195da54](https://github.com/amantru/rome-internal/commit/195da54b1fe945b4ec6cb0230509ca267c9465c7))
* **routines:** add optional unique `key` for dedup; give briefing routines human names ([#1233](https://github.com/amantru/rome-internal/issues/1233)) ([95de845](https://github.com/amantru/rome-internal/commit/95de84528a33eed0f12e2a245ddb976b48ba4361))

## [0.3.3](https://github.com/amantru/rome-internal/compare/app-runtime-v0.3.2...app-runtime-v0.3.3) (2026-06-27)


### Features

* **channels:** add Feishu/Lark channel adapter ([#1219](https://github.com/amantru/rome-internal/issues/1219)) ([7b9195f](https://github.com/amantru/rome-internal/commit/7b9195fc8e07397de7b03d4b3205301730f4705d))

## [0.3.2](https://github.com/amantru/rome-internal/compare/app-runtime-v0.3.1...app-runtime-v0.3.2) (2026-06-27)


### Features

* **apps:** deliver chat session to widgets via global-params channel, not URL query ([#1179](https://github.com/amantru/rome-internal/issues/1179)) ([828746b](https://github.com/amantru/rome-internal/commit/828746b81785609fddf51d04780cc3268954e65b))

## [0.3.0](https://github.com/amantru/rome-internal/compare/app-runtime-v0.2.1...app-runtime-v0.3.0) (2026-06-13)


### ⚠ BREAKING CHANGES

* make ActionResult a status-discriminated union ([#814](https://github.com/amantru/rome-internal/issues/814))
* hide IPC/worker transport from app authors (RFC 030) ([#773](https://github.com/amantru/rome-internal/issues/773))
* **apps:** unify suspendable actions + inline components into one pendingInteraction ([#740](https://github.com/amantru/rome-internal/issues/740))

### Features

* **actions:** suspendable actions — hand a turn off to an app surface ([#716](https://github.com/amantru/rome-internal/issues/716)) ([7de3129](https://github.com/amantru/rome-internal/commit/7de3129162b5c4546d6e38f0d5db1094249d644e))
* **app-runtime:** in-process fallback for worker→main RPC ([#722](https://github.com/amantru/rome-internal/issues/722)) ([cf32b78](https://github.com/amantru/rome-internal/commit/cf32b7859c8700106b4d59ebb0e045ff68f4db11))
* **apps:** inline app components — render app-defined components in webchat ([#729](https://github.com/amantru/rome-internal/issues/729)) ([cf3dac1](https://github.com/amantru/rome-internal/commit/cf3dac1dfb4f0cbf8e3162f18274da289fce8d8e))
* **apps:** unify suspendable actions + inline components into one pendingInteraction ([#740](https://github.com/amantru/rome-internal/issues/740)) ([29cf797](https://github.com/amantru/rome-internal/commit/29cf797b3c5eae1344c55710bb240884c8ef489f))
* **channels:** per-channel agent routing for Discord ([#676](https://github.com/amantru/rome-internal/issues/676)) ([7e65a12](https://github.com/amantru/rome-internal/commit/7e65a12c0c67183eff8c482ea7a80753361f914c))
* **core:** guardian onboarding notice when no AI tool is configured ([#841](https://github.com/amantru/rome-internal/issues/841)) ([7b37696](https://github.com/amantru/rome-internal/commit/7b3769655cd323df3b0afb5737508ad93345d306))
* **events:** capture event payload schema in the event catalog ([#751](https://github.com/amantru/rome-internal/issues/751)) ([3733995](https://github.com/amantru/rome-internal/commit/3733995b71d451548a19761d3e790ef135ec7cc0))
* hide IPC/worker transport from app authors (RFC 030) ([#773](https://github.com/amantru/rome-internal/issues/773)) ([2948e11](https://github.com/amantru/rome-internal/commit/2948e119cfc10671c29dbe2e8aacff9346e4a81c))
* **inbox:** make Discord channel-control cue capability-aware ([#824](https://github.com/amantru/rome-internal/issues/824)) ([37698c4](https://github.com/amantru/rome-internal/commit/37698c4aaca17f6110f4dced0ff04fb574ca1b00))
* interactive summon + typed Workflow Studio pipeline ([#844](https://github.com/amantru/rome-internal/issues/844)) ([b99cc8e](https://github.com/amantru/rome-internal/commit/b99cc8e2933c0070603eee89812bd7c8b1c01a8d))
* make ActionResult a status-discriminated union ([#814](https://github.com/amantru/rome-internal/issues/814)) ([a5a0010](https://github.com/amantru/rome-internal/commit/a5a00108d3f17e13decddb143545bed626f423e8))
* **system:** generic show_app action ([#868](https://github.com/amantru/rome-internal/issues/868)) ([41e4838](https://github.com/amantru/rome-internal/commit/41e483881a5495eafb9c7ad22f099ce37a02a809))
* update version of app-web-sdk ([#785](https://github.com/amantru/rome-internal/issues/785)) ([1e5822b](https://github.com/amantru/rome-internal/commit/1e5822b4a2eb3393b306f5e28d5169b9743e3346))
* **workflow-studio:** fire-and-forget workflow_preview widget ([#867](https://github.com/amantru/rome-internal/issues/867)) ([998cd3f](https://github.com/amantru/rome-internal/commit/998cd3fa0e1cd08694efa34ae763506bfefe23d4))


### Bug Fixes

* **app-runtime:** enforce timeout on worker-rpc in-process path ([#723](https://github.com/amantru/rome-internal/issues/723)) ([9178f07](https://github.com/amantru/rome-internal/commit/9178f071ca5833385f796d57d58385e5f152c584))

## [0.2.1](https://github.com/amantru/rome-internal/compare/app-runtime-v0.2.0...app-runtime-v0.2.1) (2026-06-05)


### Features

* **app-runtime:** worker→main service proxies; unify schedule-event ([#641](https://github.com/amantru/rome-internal/issues/641)) ([f48991a](https://github.com/amantru/rome-internal/commit/f48991a3b80db575f7b572a97c9ac7fb9a07102c))
* **events:** expose the event catalog as a searchable action ([#635](https://github.com/amantru/rome-internal/issues/635)) ([7f06a09](https://github.com/amantru/rome-internal/commit/7f06a09474874e153a73d1c0a479f4586e4e4bab))
* **routines:** create routines from chat ([#631](https://github.com/amantru/rome-internal/issues/631)) ([7e3dc61](https://github.com/amantru/rome-internal/commit/7e3dc616fc9f74764ef7a1148aff5aa2a7451352))
* **system:** delete a routine by describing it (search_routine + delete_routine) ([#637](https://github.com/amantru/rome-internal/issues/637)) ([f57ee36](https://github.com/amantru/rome-internal/commit/f57ee36d06b9dc483b5657fa55189e2c6c97f918))
* **workflow:** create a workflow app as an atomic capability ([#632](https://github.com/amantru/rome-internal/issues/632)) ([5a741a2](https://github.com/amantru/rome-internal/commit/5a741a2b8d8c7758a582830d553ca063ad24c856))

## [0.1.1](https://github.com/amantru/rome-internal/compare/app-runtime-v0.1.0...app-runtime-v0.1.1) (2026-05-07)


### Features

* **approvals:** in-chat approval cards (simple approve/reject) ([#75](https://github.com/amantru/rome-internal/issues/75)) ([07e9bad](https://github.com/amantru/rome-internal/commit/07e9bad27262a9a54189e0e67b24afe5938ae8c0))
* **apps:** add app-template package and create-from-template flow ([#83](https://github.com/amantru/rome-internal/issues/83)) ([65d4cb1](https://github.com/amantru/rome-internal/commit/65d4cb1a6fcf5d7f35fe345bff483b4c259c1620))
* **obs:** OTEL telemetry SDK + span/metric instrumentation ([#52](https://github.com/amantru/rome-internal/issues/52)) ([aea6b77](https://github.com/amantru/rome-internal/commit/aea6b77726ccd67fe74d374f11f885a7046c0ad7))


### Bug Fixes

* **app-runtime-sdk:** lift dist-pointing exports to top level so published package resolves ([#150](https://github.com/amantru/rome-internal/issues/150)) ([e852e6b](https://github.com/amantru/rome-internal/commit/e852e6b3e259f63c85b57dc81fb787d442e8b633))

## 0.1.0

### Minor Changes

- e49cb66: Backfill the first real publish since `0.0.1` was pinned to npm. Changes accumulated on `main` without a bump; this changeset ships them in one go.

  User-visible additions:
  - New IPC subsystem: `IpcRpc`, `getWorkerIpc`, `createWorkerProcessTransport`, `createChildProcessTransport`, plus `IpcRpcTimeoutError` / `IpcRpcDisconnectError` / `IpcStreamError` and the `IpcMessage` / `IpcTransport` / `IpcCallContext` / `IpcInboundStream` / `IpcOutboundStream` types. Apps can now talk to a worker over IPC without owning the framing.
  - `AgentMessage` carries accounting and turn metadata: new `AgentTokenUsage`, `AgentContextUsage`, `AgentAccounting` types, with `accounting?` on `result` / `error` and an optional `turnId?` on `session_init`.
  - `OutgoingMessage.turnId?` lets channels correlate outbound messages with the agent turn that produced them (web chat groups concurrent turns by it; other channels may ignore).
  - `NormalizedMessage.channel` accepts `"telegram_user"` (Telegram user-account login).
  - `tool_use` / `tool_result` now carry an `id` / `toolUseId` and optional `startedAt` / `endedAt`. **Breaking** for any consumer that constructs or pattern-matches these variants — the result variant's tool-call id moved from no-id to `toolUseId`, so subagent boundaries can pair calls correctly. This is what forces a `minor` (rather than `patch`) bump under `0.x.y`.
  - `tsconfig.app.json` is now exported (`./tsconfig.app.json`) and shipped in `files`, so consumers can `extends` it directly.

  `@rome-os/app-web-sdk` has no publishable-surface changes since `0.0.5` (only a CLAUDE.md doc landed) and is intentionally omitted from this changeset — the release workflow will skip it.
