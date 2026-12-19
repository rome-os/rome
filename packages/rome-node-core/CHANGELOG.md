# Changelog

## [0.2.0](https://github.com/rome-os/rome/compare/node-core-v0.1.16...node-core-v0.2.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **desktop:** control multiple windows in one app session ([#3357](https://github.com/rome-os/rome/issues/3357))
* **desktop:** On a Mac, `rome-node connect` stops hosting window control, and `rome-node computer-use setup` is gone. Run the Rome Mac app on that Mac to answer `computer.*` calls. `rome-node device run <mac> computer.*` still reaches a Mac that runs the app.
* **computer-use:** keep calls running through Stop Sharing ([#3205](https://github.com/rome-os/rome/issues/3205))
* **computer-use:** drop chat ownership of window sessions ([#3203](https://github.com/rome-os/rome/issues/3203))
* **computer-use:** bind CLI window sessions to chats ([#3193](https://github.com/rome-os/rome/issues/3193))
* **computer-use:** agents use the Mac through rome-node only ([#3180](https://github.com/rome-os/rome/issues/3180))

### Features

* **computer-use:** agents use the Mac through rome-node only ([#3180](https://github.com/rome-os/rome/issues/3180)) ([ed082ef](https://github.com/rome-os/rome/commit/ed082eff242a3fff06f48409fbf8c0e6acdbcf39))
* **computer-use:** bind CLI window sessions to chats ([#3193](https://github.com/rome-os/rome/issues/3193)) ([0539685](https://github.com/rome-os/rome/commit/0539685ef21577761b2ba9590cc551c929ca7f4f))
* **computer-use:** drop chat ownership of window sessions ([#3203](https://github.com/rome-os/rome/issues/3203)) ([908ec99](https://github.com/rome-os/rome/commit/908ec9908e0664668170cf49025ff23bc48a9164))
* **computer-use:** enforce per-chat Mac approvals in Core ([#3100](https://github.com/rome-os/rome/issues/3100)) ([dc9fe68](https://github.com/rome-os/rome/commit/dc9fe68b77885eb0dc8ffae17ae0b20579075aa8))
* **computer-use:** keep calls running through Stop Sharing ([#3205](https://github.com/rome-os/rome/issues/3205)) ([b1ffca5](https://github.com/rome-os/rome/commit/b1ffca5795873e321b59ca291d7a63d42f43c4ca))
* **desktop:** add the Windows app, unsigned and unreleased ([#3430](https://github.com/rome-os/rome/issues/3430)) ([ff3d033](https://github.com/rome-os/rome/commit/ff3d033b57220a4bb6d6f0c5681f20ab2be2a20a))
* **desktop:** control multiple windows in one app session ([#3357](https://github.com/rome-os/rome/issues/3357)) ([fbd5c2c](https://github.com/rome-os/rome/commit/fbd5c2cf6b92ed82d9cbdb3fe307b394f00439a2))
* **desktop:** redo the Mac app sign-in guide ([#3235](https://github.com/rome-os/rome/issues/3235)) ([6d98dba](https://github.com/rome-os/rome/commit/6d98dba97056382eb0be3dcca647cbf33f77354c))
* **desktop:** run Computer Use inside the Mac app ([#3233](https://github.com/rome-os/rome/issues/3233)) ([cca06ca](https://github.com/rome-os/rome/commit/cca06ca2dce6057ac6da11882999daa7981094fb))
* **rome-node:** describe returns the Computer Use guide ([#3209](https://github.com/rome-os/rome/issues/3209)) ([77ad75c](https://github.com/rome-os/rome/commit/77ad75cf420317c177d96d4535a753501f285f2a))
* **rome-node:** report changes to accessibility elements ([#3462](https://github.com/rome-os/rome/issues/3462)) ([7351892](https://github.com/rome-os/rome/commit/7351892b0791198e8859b5497a44d7edb661d49d))
* **rome-node:** select and refresh observed windows ([#3459](https://github.com/rome-os/rome/issues/3459)) ([61f242f](https://github.com/rome-os/rome/commit/61f242f5b155ad06554397af0be465c08b559b48))
* show one unread count on the iPhone and Mac app icons ([#3306](https://github.com/rome-os/rome/issues/3306)) ([2b2a846](https://github.com/rome-os/rome/commit/2b2a846f260344948735ce0a276bf9163364d7f3))


### Bug Fixes

* **computer-use:** fix scroll page size and window refusals ([#3207](https://github.com/rome-os/rome/issues/3207)) ([748eb8c](https://github.com/rome-os/rome/commit/748eb8c1604fb93436bd698f46bcc4158b0ea42f))
* **computer-use:** harden helper guards and capture stops ([#3216](https://github.com/rome-os/rome/issues/3216)) ([21c6d73](https://github.com/rome-os/rome/commit/21c6d734f15b9242255b45060bd49db701e6b99d))
* **computer-use:** hide the capture badge from the window list ([#3095](https://github.com/rome-os/rome/issues/3095)) ([5fe7b1c](https://github.com/rome-os/rome/commit/5fe7b1cfdbf84d98c4bea2672be34350e341cce3))
* **computer-use:** make the device switch a stop that holds ([#3204](https://github.com/rome-os/rome/issues/3204)) ([b32cd20](https://github.com/rome-os/rome/commit/b32cd200137672c4d4d778d19f31b0c0929ef9bc))
* **computer-use:** name the window that blocks an action ([#3094](https://github.com/rome-os/rome/issues/3094)) ([87124e4](https://github.com/rome-os/rome/commit/87124e4bab5142d0087ec12bb4cc9fe442c8fbe6))
* **computer-use:** pre-warm and detect the macOS ScreenCaptureKit consent alert ([#3582](https://github.com/rome-os/rome/issues/3582)) ([c7d42ec](https://github.com/rome-os/rome/commit/c7d42ec4c99b5cb87f1d33c1d9b7b3c95d4ee8f7))
* **computer-use:** retry empty trees on bind and clarify agent recovery guide ([#3580](https://github.com/rome-os/rome/issues/3580)) ([f4ed7a1](https://github.com/rome-os/rome/commit/f4ed7a1861138aa63084f8ff7c8ac93f73f2ea59))
* **computer-use:** stop a stuck helper call from blocking the Mac ([#3212](https://github.com/rome-os/rome/issues/3212)) ([fc0292a](https://github.com/rome-os/rome/commit/fc0292a17bd0173a9c90bfa3ab76a4f4bfdba965))
* **computer-use:** stop Accessibility alerts piling up after the grant ([#3093](https://github.com/rome-os/rome/issues/3093)) ([54bca3c](https://github.com/rome-os/rome/commit/54bca3c8137a14edd6b2a4bb3f6f4a14b990a562))
* **computer-use:** stop clicks from raising background windows ([#3222](https://github.com/rome-os/rome/issues/3222)) ([e48b93b](https://github.com/rome-os/rome/commit/e48b93b47e2687fe370de39f033dd495c4ac060b))
* **computer-use:** stop treating an input method window as a lock ([#3528](https://github.com/rome-os/rome/issues/3528)) ([01a7388](https://github.com/rome-os/rome/commit/01a7388c01caedd01dd6b2e5455d4e09f3470957))
* **node:** separate remote access controls ([#3234](https://github.com/rome-os/rome/issues/3234)) ([8fdd5ff](https://github.com/rome-os/rome/commit/8fdd5ffae1c6a102f97432116c1e6fd27f5b41e9))
* reconnect devices the Gateway stopped relaying for ([#3121](https://github.com/rome-os/rome/issues/3121)) ([443d5c4](https://github.com/rome-os/rome/commit/443d5c4ea9a7fe6ee96d0baf28d3633dccdb0873))
* **rome-node:** decode Windows console output in its code page ([#3492](https://github.com/rome-os/rome/issues/3492)) ([4d7cd8a](https://github.com/rome-os/rome/commit/4d7cd8ac260a19a9075bfc27092d76ea8ac06fdd))
* **rome-node:** stop remote exec's whole process tree on disconnect ([#3208](https://github.com/rome-os/rome/issues/3208)) ([0cfdf96](https://github.com/rome-os/rome/commit/0cfdf965b635b92cf5c877a228a1b5135cd706d7))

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
