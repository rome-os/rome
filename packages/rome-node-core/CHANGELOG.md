# Changelog

## [0.1.17](https://github.com/rome-os/rome/compare/node-core-v0.1.16...node-core-v0.1.17) (2027-01-01)


### Features

* **agent:** teach device actions in place of rome-node ([#4127](https://github.com/rome-os/rome/issues/4127)) ([c6c234d](https://github.com/rome-os/rome/commit/c6c234d2ae328bc17c502df7002555d7b1fc7124))
* **devices:** give files and screenshots of a computer as files on Rome's disk ([#4124](https://github.com/rome-os/rome/issues/4124)) ([620aa9c](https://github.com/rome-os/rome/commit/620aa9ce1ab2f119e132c5a10f9bc34b6f20338e))
* **devices:** let a computer describe its own tools ([#4123](https://github.com/rome-os/rome/issues/4123)) ([029fa10](https://github.com/rome-os/rome/commit/029fa10de6ca6facbe0364080043eb91efd9450b))
* **devices:** offer a computer's commands and windows as actions ([#4116](https://github.com/rome-os/rome/issues/4116)) ([f197c3c](https://github.com/rome-os/rome/commit/f197c3c69ca75c8dea5239d8b87cdc92b7492f35))
* **devices:** say whether an ability reads personal data ([#4137](https://github.com/rome-os/rome/issues/4137)) ([1eb99c4](https://github.com/rome-os/rome/commit/1eb99c47013fd0c6f7718356b058085a5841b796))
* **devices:** say which computer needs an update ([#4155](https://github.com/rome-os/rome/issues/4155)) ([7436592](https://github.com/rome-os/rome/commit/74365926891d94f16797666a9ef45ae5b14f4d15))
* **devices:** say why a device's ability is off ([#4135](https://github.com/rome-os/rome/issues/4135)) ([ae1d7c8](https://github.com/rome-os/rome/commit/ae1d7c8632e8438d8f5ca58d15c043f89ed8dc8e))


### Bug Fixes

* **computer-use:** keep working under other apps' windows ([#4204](https://github.com/rome-os/rome/issues/4204)) ([cf7c932](https://github.com/rome-os/rome/commit/cf7c9324117b1ff9d66d8026ba296dfa883fde49))
* **web:** stop Grant access from widening the account menu ([#4386](https://github.com/rome-os/rome/issues/4386)) ([6e204c2](https://github.com/rome-os/rome/commit/6e204c27582a313cbd1a6c167234c9f5a9a34836))

## [0.1.16](https://github.com/rome-os/rome/compare/node-core-v0.1.15...node-core-v0.1.16) (2026-12-05)


### Features

* **computer-use:** name the asking chat in the Mac consent prompt ([#3072](https://github.com/rome-os/rome/issues/3072)) ([e7907b2](https://github.com/rome-os/rome/commit/e7907b232c2ae2347fa746be610c64121264b8db))
* **computer-use:** scope a Mac approval to the asking chat ([#3073](https://github.com/rome-os/rome/issues/3073)) ([5030814](https://github.com/rome-os/rome/commit/5030814b9c146257dcf5aa1b61b82c5517c2c000))


### Bug Fixes

* **computer-use:** detect revoked Accessibility mid-session ([#3052](https://github.com/rome-os/rome/issues/3052)) ([f0d3fa6](https://github.com/rome-os/rome/commit/f0d3fa68d12c411781ff2e157849b44c18a7e55a))
* **computer-use:** gate permission probes behind opt-in ([#3051](https://github.com/rome-os/rome/issues/3051)) ([5fe65f1](https://github.com/rome-os/rome/commit/5fe65f1df1037e33fead62a5701e15f8850d0fc3))


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.16

## [0.1.15](https://github.com/rome-os/rome/compare/node-core-v0.1.14...node-core-v0.1.15) (2026-12-04)


### Features

* **computer-use:** show the virtual cursor for Accessibility actions ([#2998](https://github.com/rome-os/rome/issues/2998)) ([f15ed02](https://github.com/rome-os/rome/commit/f15ed02568480c0bc38b07ba7f56e450a096d096))
* **web:** redesign the Team settings page ([#2999](https://github.com/rome-os/rome/issues/2999)) ([3167fa4](https://github.com/rome-os/rome/commit/3167fa41174eb25acda17aa0a583e47a10eb54ad))


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.15

## [0.1.14](https://github.com/rome-os/rome/compare/node-core-v0.1.13...node-core-v0.1.14) (2026-12-03)


### Features

* **computer-use:** verify Rome Cloud origin in consent ([#2969](https://github.com/rome-os/rome/issues/2969)) ([7d6b89c](https://github.com/rome-os/rome/commit/7d6b89ce906a97d1211879f7ca3fd0d321a060f0))


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.14

## [0.1.13](https://github.com/rome-os/rome/compare/node-core-v0.1.12...node-core-v0.1.13) (2026-12-02)


### Features

* let the folder picker create folders and projects ([#2981](https://github.com/rome-os/rome/issues/2981)) ([3bf7894](https://github.com/rome-os/rome/commit/3bf7894f5ed155299926e4d15997bb2880170fd7))


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.13

## [0.1.12](https://github.com/rome-os/rome/compare/node-core-v0.1.11...node-core-v0.1.12) (2026-12-02)


### Features

* **computer-use:** animate cursor for pointer actions ([#2966](https://github.com/rome-os/rome/issues/2966)) ([20959fc](https://github.com/rome-os/rome/commit/20959fca964982140f7dbda5c13560307380df47))


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.12

## [0.1.11](https://github.com/rome-os/rome/compare/node-core-v0.1.10...node-core-v0.1.11) (2026-12-02)


### Bug Fixes

* **computer-use:** allow dragging undocked permission guide ([#2961](https://github.com/rome-os/rome/issues/2961)) ([3eb7347](https://github.com/rome-os/rome/commit/3eb73474dc7b12e3e1aabcebc6912db3cb6afba6)), closes [#2864](https://github.com/rome-os/rome/issues/2864)


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.11

## [0.1.10](https://github.com/rome-os/rome/compare/node-core-v0.1.9...node-core-v0.1.10) (2026-11-29)


### Features

* **computer-use:** support async consent auto-resume and post-approval PermissionFlow ([#2874](https://github.com/rome-os/rome/issues/2874)) ([b27400a](https://github.com/rome-os/rome/commit/b27400ae529446655860e525926a6e2699df0972))
* **desktop:** merge tray Computer Use log, probe TCC permissions, and add desktop i18n ([#2889](https://github.com/rome-os/rome/issues/2889)) ([77cbb0b](https://github.com/rome-os/rome/commit/77cbb0b6fac58460116c7f9e34258bbfe7d4b0bb))


### Bug Fixes

* **computer-use:** allow click-through macOS Dock overlay ([#2886](https://github.com/rome-os/rome/issues/2886)) ([88bbbef](https://github.com/rome-os/rome/commit/88bbbef1c7dd8f507328d056b7a864b1af5ab3e7))
* **computer-use:** polish native permission guide chrome, docking, and macOS 27 UX ([#2851](https://github.com/rome-os/rome/issues/2851)) ([c5d814f](https://github.com/rome-os/rome/commit/c5d814f71742bff63c08085d4f83d67819ec592f))
* **computer-use:** stage Rome Computer Use.app outside Rome.app to prevent macOS TCC split ([#2875](https://github.com/rome-os/rome/issues/2875)) ([c02b70d](https://github.com/rome-os/rome/commit/c02b70dc5ad5ae26c98aac326d7866afbcd38783))
* **desktop:** ship Liquid Glass AppIcon to avoid Icon Jail ([#2887](https://github.com/rome-os/rome/issues/2887)) ([727bce4](https://github.com/rome-os/rome/commit/727bce4a196bbc57211f697b611ef988e6ddbfe1)), closes [#2850](https://github.com/rome-os/rome/issues/2850)


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.10

## [0.1.9](https://github.com/rome-os/rome/compare/node-core-v0.1.8...node-core-v0.1.9) (2026-11-27)


### Features

* **node-core:** bridge the Computer Use helper ([#2719](https://github.com/rome-os/rome/issues/2719)) ([1604fc9](https://github.com/rome-os/rome/commit/1604fc9fd6ef4d41d54d3c6f39c9ce26eb59de68))
* **node-core:** serve window control on full macOS hosts ([#2767](https://github.com/rome-os/rome/issues/2767)) ([6dc564f](https://github.com/rome-os/rome/commit/6dc564ffc96c181f11e33ed24258f1b71f111116))
* **node:** add a macOS Computer Use permission guide ([#2812](https://github.com/rome-os/rome/issues/2812)) ([143ac29](https://github.com/rome-os/rome/commit/143ac29867660a8bd54ed7c49a8298d216c9e43b))
* **node:** add Audit log view to Rome Node Web UI ([#2542](https://github.com/rome-os/rome/issues/2542)) ([2511b5d](https://github.com/rome-os/rome/commit/2511b5d2579a7e5f8ab9c43edc6c0feb309600bb))
* **rome-node:** add computer-use host for node daemon ([#2565](https://github.com/rome-os/rome/issues/2565)) ([f4fa3ea](https://github.com/rome-os/rome/commit/f4fa3eaa734e9fc959ac68c36a8927cfccb11431))
* **rome-node:** add computer-use protocol bridge ([#2564](https://github.com/rome-os/rome/issues/2564)) ([8f93d6c](https://github.com/rome-os/rome/commit/8f93d6c1cf82ebf481d56782771df56d8b68992b))
* **rome-node:** add macOS native computer-use helper ([#2563](https://github.com/rome-os/rome/issues/2563)) ([ee6ceca](https://github.com/rome-os/rome/commit/ee6cecab4d646392835ced73219cf1abdf8a20a2))
* **rome-node:** add the macOS computer use helper ([#2713](https://github.com/rome-os/rome/issues/2713)) ([4a904d8](https://github.com/rome-os/rome/commit/4a904d86e94aedd9e09665a248fbe25f4c4197f1))
* **rome-node:** bundle macOS computer-use in node builds ([#2566](https://github.com/rome-os/rome/issues/2566)) ([16ecc98](https://github.com/rome-os/rome/commit/16ecc98dd3f5f2dc879da309f4a9b7bc1ffd4e54))
* **rome-node:** bundle the macOS computer-use helper ([#2792](https://github.com/rome-os/rome/issues/2792)) ([a49c3cb](https://github.com/rome-os/rome/commit/a49c3cbd2542e3df908707f10b9fc577ddf5d282))


### Bug Fixes

* **computer-use:** harden approvals, revocation, queueing, web UI, and macOS helper ([#2654](https://github.com/rome-os/rome/issues/2654)) ([ddf7451](https://github.com/rome-os/rome/commit/ddf7451a83f044bfceed71f2d33d690d16936818))
* **node-core:** keep macOS window control in background ([#2797](https://github.com/rome-os/rome/issues/2797)) ([79e2397](https://github.com/rome-os/rome/commit/79e2397de2ba2de7a4d61741db754d5de64d64fc))


### Reverts

* remove computer-use Core & Web integration (Option 1 - Part 1/2) ([#2697](https://github.com/rome-os/rome/issues/2697)) ([b5eef6f](https://github.com/rome-os/rome/commit/b5eef6f8ab8f45dad5bf45451964ea53ea6c4d21))
* remove computer-use macOS helper & Rome Node host (Option 1 - Part 2/2) ([#2700](https://github.com/rome-os/rome/issues/2700)) ([afd09fd](https://github.com/rome-os/rome/commit/afd09fdac09dc8264d9a805d624f5e781b4cf39a))


### Dependencies

* The following workspace dependencies were updated
  * optionalDependencies
    * @rome-os/node-core-darwin-arm64 bumped to 0.1.9

## [0.1.8](https://github.com/rome-os/rome/compare/node-core-v0.1.7...node-core-v0.1.8) (2026-11-11)


### Features

* **desktop:** show Rome Cloud notifications, and stay connected with Computer use off ([#1967](https://github.com/rome-os/rome/issues/1967)) ([3565ef7](https://github.com/rome-os/rome/commit/3565ef7431275a122547207a929ae0717fa32f8d))


### Bug Fixes

* **rome-node:** answer device status from the last check while a new one runs ([#1965](https://github.com/rome-os/rome/issues/1965)) ([0093b10](https://github.com/rome-os/rome/commit/0093b10267f067f0c428d0adb9a5c2692637101e))

## [0.1.7](https://github.com/rome-os/rome/compare/node-core-v0.1.6...node-core-v0.1.7) (2026-11-05)


### Features

* **core:** authenticate to Rome Cloud with signer JWTs ([#1718](https://github.com/rome-os/rome/issues/1718)) ([bd455bf](https://github.com/rome-os/rome/commit/bd455bfcfbd91995a40bc03171fce9c39b699648))

## [0.1.6](https://github.com/rome-os/rome/compare/node-core-v0.1.5...node-core-v0.1.6) (2026-11-03)


### Features

* **rome-node:** local append-only audit log on hosts ([#1647](https://github.com/rome-os/rome/issues/1647)) ([4e0f59f](https://github.com/rome-os/rome/commit/4e0f59fcd0326cdf3b1f9e4327e7f27e8b0274ba))

## [0.1.5](https://github.com/rome-os/rome/compare/node-core-v0.1.4...node-core-v0.1.5) (2026-10-23)


### Features

* let a new chat work in a folder on a connected device ([#1267](https://github.com/rome-os/rome/issues/1267)) ([c327426](https://github.com/rome-os/rome/commit/c3274267262499ebb2a8a9354b962e74c6a00c36))
* **node:** rename and remove devices from the Devices page ([#1286](https://github.com/rome-os/rome/issues/1286)) ([bb3385f](https://github.com/rome-os/rome/commit/bb3385fe2ba53c6ca353973af0c65e5fcf1a8470))

## [0.1.4](https://github.com/rome-os/rome/compare/node-core-v0.1.3...node-core-v0.1.4) (2026-10-21)


### Features

* **desktop:** connect the Mac as a device when it signs in to Rome Cloud ([#1217](https://github.com/rome-os/rome/issues/1217)) ([1df1834](https://github.com/rome-os/rome/commit/1df1834d085d3d1d5b5106795056c6f0f931ae90))

## [0.1.3](https://github.com/rome-os/rome/compare/node-core-v0.1.2...node-core-v0.1.3) (2026-10-16)


### Features

* **node:** give each device a load chart and its own activity page ([#1061](https://github.com/rome-os/rome/issues/1061)) ([68175f9](https://github.com/rome-os/rome/commit/68175f902dd92691241f5e2837f7a49d5924e501))
* **node:** record daemon activity and show it in Settings → Devices ([#1032](https://github.com/rome-os/rome/issues/1032)) ([c3e6a8f](https://github.com/rome-os/rome/commit/c3e6a8f7f0c79de276fa43acfabb511b75dfc62c))

## [0.1.2](https://github.com/rome-os/rome/compare/node-core-v0.1.1...node-core-v0.1.2) (2026-10-10)


### Features

* **node:** send raw bytes between devices and add rome-node cp ([#821](https://github.com/rome-os/rome/issues/821)) ([617a42a](https://github.com/rome-os/rome/commit/617a42abd95dab06e7600ae4e7638dcdb27c5a8c))

## [0.1.1](https://github.com/rome-os/rome/compare/node-core-v0.1.0...node-core-v0.1.1) (2026-09-25)


### Features

* **node:** share a WebSocket daemon and show device status in Settings ([#473](https://github.com/rome-os/rome/issues/473)) ([b0cccab](https://github.com/rome-os/rome/commit/b0cccab2336a7d214489d7ab7d1791a4a4bffbaf))
* **node:** support device-code authorization ([#492](https://github.com/rome-os/rome/issues/492)) ([b2a272d](https://github.com/rome-os/rome/commit/b2a272db7a0d033bcc3e9ce3c199475f43fd8433))
