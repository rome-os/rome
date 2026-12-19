# Changelog

## [0.4.3](https://github.com/rome-os/rome/compare/app-web-sdk-v0.4.2...app-web-sdk-v0.4.3) (2026-12-19)


### Features

* **ui:** add primary-text, the primary color for text ([#3378](https://github.com/rome-os/rome/issues/3378)) ([0e70b04](https://github.com/rome-os/rome/commit/0e70b047b4adc2be186f9579ec51aaa7efe0a6e4))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.3.0 to ^0.3.15

## [0.4.2](https://github.com/rome-os/rome/compare/app-web-sdk-v0.4.1...app-web-sdk-v0.4.2) (2026-11-27)


### ⚠ BREAKING CHANGES

* delete People and its app SDK ports ([#2844](https://github.com/rome-os/rome/issues/2844))

### Features

* **app-web-sdk:** build an app with no web bundle, and remove the Inbox page ([#2688](https://github.com/rome-os/rome/issues/2688)) ([cf89b1f](https://github.com/rome-os/rome/commit/cf89b1f725d6798efcb53b1cd35a4a3b7ed3c14b))
* delete People and its app SDK ports ([#2844](https://github.com/rome-os/rome/issues/2844)) ([a96c519](https://github.com/rome-os/rome/commit/a96c519f69ceba6fbdf2b26d28cb74057aaab567))


### Bug Fixes

* restore removed app SDK symbols as deprecated ([#2846](https://github.com/rome-os/rome/issues/2846)) ([8cbb311](https://github.com/rome-os/rome/commit/8cbb3110aadec58e36b4556b346752006718ad34))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.3.0 to ^0.3.14

## [0.4.1](https://github.com/rome-os/rome/compare/app-web-sdk-v0.4.0...app-web-sdk-v0.4.1) (2026-11-15)


### Features

* **app-runtime:** let an app action show its card in the dashboard chat without waiting ([#2038](https://github.com/rome-os/rome/issues/2038)) ([98bca00](https://github.com/rome-os/rome/commit/98bca0038c677c34a26075e557f4f55765df2329))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.3.0 to ^0.3.11

## [0.4.0](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.7...app-web-sdk-v0.4.0) (2026-11-03)


### ⚠ BREAKING CHANGES

* remove chat handoff and its handback approval ([#1645](https://github.com/rome-os/rome/issues/1645))

### Features

* remove chat handoff and its handback approval ([#1645](https://github.com/rome-os/rome/issues/1645)) ([001214b](https://github.com/rome-os/rome/commit/001214b9ccbbfa5e6e2dcc0f933d2246d610ca25))

## [0.3.7](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.6...app-web-sdk-v0.3.7) (2026-10-11)


### Bug Fixes

* **app-web-sdk:** show non-JSON login errors and drop duplicated CLI and runtime code ([#853](https://github.com/rome-os/rome/issues/853)) ([1c46dcc](https://github.com/rome-os/rome/commit/1c46dcc0017920e8c1da454294ab22d04d299d83))

## [0.3.6](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.5...app-web-sdk-v0.3.6) (2026-10-10)


### Bug Fixes

* **app-web-sdk:** stop double-decoding app paths and show non-JSON CLI errors ([#846](https://github.com/rome-os/rome/issues/846)) ([2b36e88](https://github.com/rome-os/rome/commit/2b36e886ff62b54fec19e0b0e3274370eb5a116b))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.3.0 to ^0.3.4

## [0.3.5](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.4...app-web-sdk-v0.3.5) (2026-09-25)


### Features

* **node:** add remote computer CLI ([#459](https://github.com/rome-os/rome/issues/459)) ([79ae0c2](https://github.com/rome-os/rome/commit/79ae0c27a47da6d009ffcd91f14c996042cb234f))
* **ui:** split chat and app canvas tokens ([#447](https://github.com/rome-os/rome/issues/447)) ([d9a491f](https://github.com/rome-os/rome/commit/d9a491f4a2bf8be5dabfb50824d976f19d0fc7f6))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.3.0 to ^0.3.3

## [0.3.4](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.3...app-web-sdk-v0.3.4) (2026-09-15)


### Features

* **onboarding:** collapse cloud setup into the welcome conversation ([#222](https://github.com/rome-os/rome/issues/222)) ([00c96f7](https://github.com/rome-os/rome/commit/00c96f714d753ebe9cfb079d888d72daf04b8da5))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.2.2 to ^0.3.0

## [0.3.3](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.2...app-web-sdk-v0.3.3) (2026-09-10)


### Bug Fixes

* **app-web-sdk:** resolve app renderer from the SDK ([#301](https://github.com/rome-os/rome/issues/301)) ([ff0a3fe](https://github.com/rome-os/rome/commit/ff0a3fe024fc1ad80f5765df5df4465b8e7e672a))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.2.2 to ^0.2.7

## [0.3.2](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.1...app-web-sdk-v0.3.2) (2026-09-09)


### Bug Fixes

* **app-web-sdk:** drop unused styling dependencies ([#307](https://github.com/rome-os/rome/issues/307)) ([51646ee](https://github.com/rome-os/rome/commit/51646eebda470d698e4db678af63db140a059948)), closes [#283](https://github.com/rome-os/rome/issues/283)


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.2.2 to ^0.2.6

## [0.3.1](https://github.com/rome-os/rome/compare/app-web-sdk-v0.3.0...app-web-sdk-v0.3.1) (2026-09-05)


### Features

* **deps:** upgrade Rslib to 1.0.0 ([#234](https://github.com/rome-os/rome/issues/234)) ([2f3736e](https://github.com/rome-os/rome/commit/2f3736e7912021a593f2733a8b2a66887d003847))


### Dependencies

* The following workspace dependencies were updated
  * peerDependencies
    * @rome-os/ui bumped from ^0.2.2 to ^0.2.5

## [0.3.0](https://github.com/rome-os/rome/compare/app-web-sdk-v0.2.22...app-web-sdk-v0.3.0) (2026-08-28)


### ⚠ BREAKING CHANGES

* **app-web-sdk:** apps that import `@rome-os/app-web-sdk/styles` must declare `@rome-os/ui` themselves.

### Features

* **app-web-sdk:** take the component kit as a peer dependency ([#102](https://github.com/rome-os/rome/issues/102)) ([33d4cb3](https://github.com/rome-os/rome/commit/33d4cb360b3bd0927971d054d4361b5363414af4))

## [0.2.22](https://github.com/rome-os/rome/compare/app-web-sdk-v0.2.21...app-web-sdk-v0.2.22) (2026-08-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.2.2

## [0.2.21](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.20...app-web-sdk-v0.2.21) (2026-08-19)


### Features

* **apps:** publish source with store bundles ([#2364](https://github.com/amantru/rome-internal/issues/2364)) ([11285c9](https://github.com/amantru/rome-internal/commit/11285c9564e54a5b86d4bcf483d918a6e59afb84))
* move constant geometry and typography tokens into kit ([#2315](https://github.com/amantru/rome-internal/issues/2315)) ([b428daf](https://github.com/amantru/rome-internal/commit/b428daf3f16b6388e338752a2fa822674e3db13b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.2.2

## [0.2.20](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.19...app-web-sdk-v0.2.20) (2026-08-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.2.1

## [0.2.19](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.18...app-web-sdk-v0.2.19) (2026-08-15)


### Bug Fixes

* **apps:** migrate shadows to elevation scale ([#2188](https://github.com/amantru/rome-internal/issues/2188)) ([cf5b492](https://github.com/amantru/rome-internal/commit/cf5b492d057ecd212b0517e3f9c3239e3000244f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.2.0

## [0.2.18](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.17...app-web-sdk-v0.2.18) (2026-08-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.1.7

## [0.2.17](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.16...app-web-sdk-v0.2.17) (2026-08-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.1.6

## [0.2.16](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.15...app-web-sdk-v0.2.16) (2026-08-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.1.5

## [0.2.15](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.14...app-web-sdk-v0.2.15) (2026-08-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.1.4

## [0.2.14](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.13...app-web-sdk-v0.2.14) (2026-08-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.1.3

## [0.2.13](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.12...app-web-sdk-v0.2.13) (2026-08-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.1.2

## [0.2.12](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.11...app-web-sdk-v0.2.12) (2026-08-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/ui bumped to 0.1.1

## [0.2.11](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.10...app-web-sdk-v0.2.11) (2026-08-05)


### Bug Fixes

* **deps:** align tailwind-merge on ^3.6.0 across Tailwind 4 hosts ([#1941](https://github.com/amantru/rome-internal/issues/1941)) ([b306b12](https://github.com/amantru/rome-internal/commit/b306b127b1eac17f72a532ce831e98d71c8f7b21))

## [0.2.10](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.9...app-web-sdk-v0.2.10) (2026-07-17)


### Bug Fixes

* **web:** remove integrations settings route ([#1703](https://github.com/amantru/rome-internal/issues/1703)) ([64de68c](https://github.com/amantru/rome-internal/commit/64de68c9ae649ce6058a79cfa33ce082140987ef))

## [0.2.9](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.8...app-web-sdk-v0.2.9) (2026-07-15)


### Bug Fixes

* **app-web-sdk:** decouple runtime types and publish with pnpm ([#1666](https://github.com/amantru/rome-internal/issues/1666)) ([3432833](https://github.com/amantru/rome-internal/commit/343283360af59e54d3d813902b70626712735ad9))

## [0.2.8](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.7...app-web-sdk-v0.2.8) (2026-07-15)


### Bug Fixes

* **sdk:** restore pending SDK release tracking ([#1661](https://github.com/amantru/rome-internal/issues/1661)) ([3b1ecf9](https://github.com/amantru/rome-internal/commit/3b1ecf98b937671eec012b15c37533c5252eb3d2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @rome-os/app-runtime bumped to 0.5.8

## [0.2.7](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.6...app-web-sdk-v0.2.7) (2026-07-08)


### Features

* **app-web-sdk:** visitor sign-out and quieter owner badge in CallerBadge ([#1410](https://github.com/amantru/rome-internal/issues/1410)) ([eed54d2](https://github.com/amantru/rome-internal/commit/eed54d2c5b161b112226aa27a6158fa2a097d53a))

## [0.2.6](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.5...app-web-sdk-v0.2.6) (2026-07-07)


### Features

* **app-web-sdk:** compact, corner-ready visitor sign-in UI ([#1407](https://github.com/amantru/rome-internal/issues/1407)) ([b450c33](https://github.com/amantru/rome-internal/commit/b450c33db411ed6f3e68764d947aa1df5483b7d4))

## [0.2.5](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.4...app-web-sdk-v0.2.5) (2026-07-07)


### Features

* reusable Rome Cloud visitor sign-in for apps ([#1391](https://github.com/amantru/rome-internal/issues/1391)) ([bd7acb4](https://github.com/amantru/rome-internal/commit/bd7acb467ed5cf08dd9bd486965cc7940c2629e9))

## [0.2.4](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.3...app-web-sdk-v0.2.4) (2026-07-07)


### Features

* host-resolved caller identity for apps (request.caller + useCaller) ([#1370](https://github.com/amantru/rome-internal/issues/1370)) ([d0b03ec](https://github.com/amantru/rome-internal/commit/d0b03ec1451a806fd8c68c231e8872e455ad5d62))

## [0.2.3](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.2...app-web-sdk-v0.2.3) (2026-06-29)


### Features

* expose Rome Cloud viewer identity helpers ([22697ec](https://github.com/amantru/rome-internal/commit/22697ecc66b4ec69184318f769da5338e5b30182))

## [0.2.2](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.2.1...app-web-sdk-v0.2.2) (2026-06-27)


### Features

* **app-web-sdk:** publish store sidecar metadata ([5b5c11b](https://github.com/amantru/rome-internal/commit/5b5c11bb6390264ed7866cd588ffa917e1a18930))

## [0.2.0](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.1.1...app-web-sdk-v0.2.0) (2026-06-13)


### ⚠ BREAKING CHANGES

* **app-web-sdk:** merge the store CLI into the rome bin, drop pantheon-cli ([#784](https://github.com/amantru/rome-internal/issues/784))
* **apps:** unify suspendable actions + inline components into one pendingInteraction ([#740](https://github.com/amantru/rome-internal/issues/740))

### Features

* **actions:** suspendable actions — hand a turn off to an app surface ([#716](https://github.com/amantru/rome-internal/issues/716)) ([7de3129](https://github.com/amantru/rome-internal/commit/7de3129162b5c4546d6e38f0d5db1094249d644e))
* add Skills surface with slash-skill commands and conversational import (RFC 031) ([#819](https://github.com/amantru/rome-internal/issues/819)) ([d270dc4](https://github.com/amantru/rome-internal/commit/d270dc47b16f49ab7b57538b7a9ef7f9fcabaa4c))
* **app-web-sdk:** add "preview" shell mode and isPreview() helper ([#855](https://github.com/amantru/rome-internal/issues/855)) ([b24b0b9](https://github.com/amantru/rome-internal/commit/b24b0b925712ce45ef1707861547c1e6881a4cf0))
* **app-web-sdk:** let apps start chat in a project ([#794](https://github.com/amantru/rome-internal/issues/794)) ([fb39a9a](https://github.com/amantru/rome-internal/commit/fb39a9aafae1194e1257f207902805bf4b1c5b23))
* **app-web-sdk:** merge the store CLI into the rome bin, drop pantheon-cli ([#784](https://github.com/amantru/rome-internal/issues/784)) ([afbb802](https://github.com/amantru/rome-internal/commit/afbb802e8cbb968ff4de8edb8458236742ba4ef9))
* **apps:** inline app components — render app-defined components in webchat ([#729](https://github.com/amantru/rome-internal/issues/729)) ([cf3dac1](https://github.com/amantru/rome-internal/commit/cf3dac1dfb4f0cbf8e3162f18274da289fce8d8e))
* **apps:** onboarding app + SDK host navigation ([#724](https://github.com/amantru/rome-internal/issues/724)) ([523258d](https://github.com/amantru/rome-internal/commit/523258d354253b4a3df5ee0162e04b3e36fc4489))
* **apps:** unify suspendable actions + inline components into one pendingInteraction ([#740](https://github.com/amantru/rome-internal/issues/740)) ([29cf797](https://github.com/amantru/rome-internal/commit/29cf797b3c5eae1344c55710bb240884c8ef489f))
* interactive summon + typed Workflow Studio pipeline ([#844](https://github.com/amantru/rome-internal/issues/844)) ([b99cc8e](https://github.com/amantru/rome-internal/commit/b99cc8e2933c0070603eee89812bd7c8b1c01a8d))
* update app-web-sdk version ([#786](https://github.com/amantru/rome-internal/issues/786)) ([c68eb49](https://github.com/amantru/rome-internal/commit/c68eb4984e2ce4eb669a4ae0e23d84c46454fa71))


### Bug Fixes

* **app-web-sdk:** widen RomeAppThemeName to string ([#698](https://github.com/amantru/rome-internal/issues/698)) ([91c40ee](https://github.com/amantru/rome-internal/commit/91c40eef4cb69331d7eb75c196aac6dca9500095))

## [0.1.1](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.1.0...app-web-sdk-v0.1.1) (2026-06-05)


### Features

* **app-sdk:** theme token utility parity + themeName for apps ([#691](https://github.com/amantru/rome-internal/issues/691)) ([9c38dc8](https://github.com/amantru/rome-internal/commit/9c38dc8176dd29f6e27e542a7fd862790741c77c))
* **app-web-sdk:** render app pop-ups inside the app's Shadow DOM ([#634](https://github.com/amantru/rome-internal/issues/634)) ([c626156](https://github.com/amantru/rome-internal/commit/c62615676309fb028ba8334e40e5bbfd08d7adb3))
* **web:** apps inherit host theme across the shadow boundary + dev styleguide ([#600](https://github.com/amantru/rome-internal/issues/600)) ([3eeaa23](https://github.com/amantru/rome-internal/commit/3eeaa23ccabe2e75d9456efc1a7436e577fac177))

## [0.0.6](https://github.com/amantru/rome-internal/compare/app-web-sdk-v0.0.5...app-web-sdk-v0.0.6) (2026-05-07)


### Features

* **apps:** add app-template package and create-from-template flow ([#83](https://github.com/amantru/rome-internal/issues/83)) ([65d4cb1](https://github.com/amantru/rome-internal/commit/65d4cb1a6fcf5d7f35fe345bff483b4c259c1620))
* Unify public framework entry across rome_apps and app-template ([#91](https://github.com/amantru/rome-internal/issues/91)) ([63d2960](https://github.com/amantru/rome-internal/commit/63d29601f0ac5068662e039d53b1642cf23f558a))


### Bug Fixes

* **app-runtime-sdk:** lift dist-pointing exports to top level so published package resolves ([#150](https://github.com/amantru/rome-internal/issues/150)) ([e852e6b](https://github.com/amantru/rome-internal/commit/e852e6b3e259f63c85b57dc81fb787d442e8b633))
