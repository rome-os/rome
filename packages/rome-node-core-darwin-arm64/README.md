# Rome Computer Use for Apple Silicon

This package contains the signed and notarized `Rome Computer Use.app` for
arm64 macOS. Install `@rome-os/node` or `@rome-os/node-core` to get the
helper as an optional dependency.

The copy in this package is only a template. `rome-node` copies it to
`~/.rome-computer-use/Rome Computer Use.app`, the one helper each Mac user
shares with the Rome app, when that copy is missing or an older build, and
runs it there as a launch agent. See the
[Rome Node documentation](https://github.com/rome-os/rome/blob/main/docs/rome-node.md#screen-control-on-macos)
for macOS permissions.
