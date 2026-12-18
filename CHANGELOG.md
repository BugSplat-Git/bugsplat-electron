## [2.0.1](https://github.com/BugSplat-Git/bugsplat-electron/compare/v2.0.0...v2.0.1) (2026-12-18)


### Bug Fixes

* stop the breadcrumbs warning at a clean quit ([#32](https://github.com/BugSplat-Git/bugsplat-electron/issues/32)) ([99f9a69](https://github.com/BugSplat-Git/bugsplat-electron/commit/99f9a69538ca0e36b43c9bb3d4eff6e936b2c108))

# [2.0.0](https://github.com/BugSplat-Git/bugsplat-electron/compare/v1.4.0...v2.0.0) (2026-12-18)


* feat!: rename the feedback title to group ([#30](https://github.com/BugSplat-Git/bugsplat-electron/issues/30)) ([b9dd249](https://github.com/BugSplat-Git/bugsplat-electron/commit/b9dd24942038a7797829edca9c397d5792f4aa7c))


### BREAKING CHANGES

* `PendingReport.title` is now `PendingReport.group`. A `beforePost` hook that reads or sets `report.title` on a feedback report must use `report.group`.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>

* test: check the feedback group whether bugsplat posts it as group or title

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01KepLhxeGV8ZuHjQDzeS3fR

# [1.4.0](https://github.com/BugSplat-Git/bugsplat-electron/compare/v1.3.1...v1.4.0) (2026-12-18)


### Features

* experimental replay and breadcrumbs, with native crash uploads that carry them ([#25](https://github.com/BugSplat-Git/bugsplat-electron/issues/25)) ([6a28583](https://github.com/BugSplat-Git/bugsplat-electron/commit/6a2858367cd5bc30f0dee3c6a736f9194208a1c6))

## [1.3.1](https://github.com/BugSplat-Git/bugsplat-electron/compare/v1.3.0...v1.3.1) (2026-12-04)


### Bug Fixes

* harden renderer trust and fix bugs from the SDK review ([#23](https://github.com/BugSplat-Git/bugsplat-electron/issues/23)) ([89177e0](https://github.com/BugSplat-Git/bugsplat-electron/commit/89177e03fc70c5a7dba06631af00d7a7ff63f171))

# [1.3.0](https://github.com/BugSplat-Git/bugsplat-electron/compare/v1.2.0...v1.3.0) (2026-12-02)


### Features

* experimental main-process hang detection ([#24](https://github.com/BugSplat-Git/bugsplat-electron/issues/24)) ([dff2784](https://github.com/BugSplat-Git/bugsplat-electron/commit/dff27844420c816507585cb5f746415f436920de))

# [1.2.0](https://github.com/BugSplat-Git/bugsplat-electron/compare/v1.1.0...v1.2.0) (2026-12-02)


### Features

* report renderer hangs only with a stack, and add experimentalNativeRendererHangs ([#22](https://github.com/BugSplat-Git/bugsplat-electron/issues/22)) ([0f24ec6](https://github.com/BugSplat-Git/bugsplat-electron/commit/0f24ec6dcaf9ada290dff2b2bad70caaf1520899))

# [1.1.0](https://github.com/BugSplat-Git/bugsplat-electron/compare/v1.0.0...v1.1.0) (2026-11-30)


### Features

* **example:** restyle the example app to match the BugSplat sample design ([#14](https://github.com/BugSplat-Git/bugsplat-electron/issues/14)) ([93e0891](https://github.com/BugSplat-Git/bugsplat-electron/commit/93e0891cf287aa14cf8c873854f34aac5e73e94b))

# 1.0.0 (2026-10-20)


### Bug Fixes

* **ci:** release with an admin token so semantic-release can push to main ([#12](https://github.com/BugSplat-Git/bugsplat-electron/issues/12)) ([8116177](https://github.com/BugSplat-Git/bugsplat-electron/commit/8116177ebdf8f76c109aee182133a339a91ced08))
* pass the npm token to setup-node's npmrc and clear npm audit findings ([#10](https://github.com/BugSplat-Git/bugsplat-electron/issues/10)) ([36bafcf](https://github.com/BugSplat-Git/bugsplat-electron/commit/36bafcf7965122438fa206939fff2bedda2078cd))


### Features

* initial @bugsplat/electron SDK ([#1](https://github.com/BugSplat-Git/bugsplat-electron/issues/1)) ([c8d8340](https://github.com/BugSplat-Git/bugsplat-electron/commit/c8d834023e24ceab347a8520da6d411dc1c6f25b))
