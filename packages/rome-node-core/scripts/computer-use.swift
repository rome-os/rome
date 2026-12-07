import Darwin
import Foundation
import Security

let files = FileManager.default
let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
let repository = package.deletingLastPathComponent().deletingLastPathComponent()
let native = package.appendingPathComponent("native", isDirectory: true)
let appName = "Rome Computer Use.app"
let executableName = "RomeComputerUse"
let bundleID = "com.rome.computer-use.helper"
let releaseTeam = "4YWXB26F39"
let generationKey = "RomeHelperGeneration"
let testKey = "RomeComputerUseSelfTest"

// macOS grants permissions to this requirement, so raising the generation in Info.plist retires older helpers.
func designatedRequirement(team: String, generation: String) -> String {
    #"identifier "\#(bundleID)" and anchor apple generic and certificate leaf[subject.OU] = "\#(team)" and info[\#(generationKey)] = "\#(generation)""#
}

func releaseSigningRequirement(generation: String) -> String {
    designatedRequirement(team: releaseTeam, generation: generation) +
        " and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13]"
}

func validTeam(_ team: String) -> Bool {
    team.utf8.count == 10 && team.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) }
}

struct BuildError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

func run(_ path: String, _ arguments: [String]) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = arguments
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { throw BuildError("\(path) failed (\(process.terminationStatus))") }
}

func infoPlist(_ app: URL) -> URL { app.appendingPathComponent("Contents/Info.plist") }
func executable(_ app: URL) -> URL { app.appendingPathComponent("Contents/MacOS/\(executableName)") }
func bundleIcon(_ app: URL) -> URL { app.appendingPathComponent("Contents/Resources/icon.icns") }
func assetCatalog(_ app: URL) -> URL { app.appendingPathComponent("Contents/Resources/Assets.car") }

func validateIconResource(_ url: URL, name: String, validate: (FileHandle, Int64) throws -> Bool) throws {
    var info = stat()
    guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
          let handle = try? FileHandle(forReadingFrom: url) else { throw BuildError("Missing \(name) at \(url.path).") }
    defer { try? handle.close() }
    guard (try? validate(handle, info.st_size)) == true else {
        throw BuildError("Invalid \(name) at \(url.path).")
    }
}

func readBigEndianUInt32(_ data: Data, at offset: Int) -> UInt32 {
    data.withUnsafeBytes { UInt32(bigEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self)) }
}

func validateIcon(_ url: URL) throws {
    try validateIconResource(url, name: "Rome icon") { handle, fileSize in
        guard fileSize > 8, let header = try handle.read(upToCount: 8), header.count == 8,
              header.prefix(4) == Data("icns".utf8),
              Int64(readBigEndianUInt32(header, at: 4)) == fileSize else { return false }

        var offset: Int64 = 8
        while offset < fileSize {
            guard fileSize - offset >= 8 else { return false }
            try handle.seek(toOffset: UInt64(offset))
            guard let entry = try handle.read(upToCount: 8), entry.count == 8 else { return false }
            let entrySize = Int64(readBigEndianUInt32(entry, at: 4))
            guard entrySize >= 8, entrySize <= fileSize - offset else { return false }
            offset += entrySize
        }
        return offset == fileSize
    }
}

func validateAssetCatalog(_ url: URL) throws {
    try validateIconResource(url, name: "Rome asset catalog") { handle, fileSize in
        guard let header = try handle.read(upToCount: 32), header.count == 32,
              header.prefix(8) == Data("BOMStore".utf8),
              readBigEndianUInt32(header, at: 8) == 1,
              readBigEndianUInt32(header, at: 12) > 0 else { return false }

        let indexOffset = Int64(readBigEndianUInt32(header, at: 16))
        let indexLength = Int64(readBigEndianUInt32(header, at: 20))
        let varsOffset = Int64(readBigEndianUInt32(header, at: 24))
        let varsLength = Int64(readBigEndianUInt32(header, at: 28))
        return indexOffset >= 32 && indexLength > 0 && indexOffset + indexLength <= fileSize &&
            varsOffset >= 32 && varsLength > 0 && varsOffset + varsLength <= fileSize
    }
}

func plist(_ url: URL) throws -> [String: Any] {
    let data = try Data(contentsOf: url)
    guard let info = try PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any]
    else { throw BuildError("The app lacks a valid Info.plist.") }
    return info
}

func isDirectory(_ url: URL) -> Bool {
    var info = stat()
    return lstat(url.path, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR
}

func validate(_ app: URL, signed: Bool = false, release: Bool = false, allowLegacyIcon: Bool = false) throws {
    let infoPath = infoPlist(app)
    let binary = executable(app)
    var plistInfo = stat(), binaryInfo = stat()
    guard app.lastPathComponent == appName,
          isDirectory(app), isDirectory(infoPath.deletingLastPathComponent()),
          isDirectory(binary.deletingLastPathComponent()),
          lstat(infoPath.path, &plistInfo) == 0, plistInfo.st_mode & S_IFMT == S_IFREG,
          lstat(binary.path, &binaryInfo) == 0, binaryInfo.st_mode & S_IFMT == S_IFREG,
          binaryInfo.st_mode & 0o111 != 0, binaryInfo.st_size >= 32 else {
        throw BuildError("The arm64 helper app or its executable is missing.")
    }
    let handle = try FileHandle(forReadingFrom: binary)
    defer { try? handle.close() }
    guard handle.readData(ofLength: 8) == Data([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]) else {
        throw BuildError("The helper executable must be an arm64 Mach-O.")
    }
    let info = try plist(infoPath)
    guard info["CFBundleIdentifier"] as? String == bundleID,
          info["CFBundleExecutable"] as? String == executableName,
          info["CFBundlePackageType"] as? String == "APPL",
          let generation = info[generationKey] as? String, !generation.isEmpty else {
        throw BuildError("The helper bundle identity is incorrect.")
    }
    guard info["CFBundleIconFile"] as? String == "icon",
          isDirectory(bundleIcon(app).deletingLastPathComponent()) else {
        throw BuildError("The helper bundle has no Rome icon.")
    }
    try validateIcon(bundleIcon(app))
    let iconName = info["CFBundleIconName"]
    let assets = assetCatalog(app)
    var assetsInfo = stat()
    let legacyIcon = allowLegacyIcon && iconName == nil && lstat(assets.path, &assetsInfo) != 0 && errno == ENOENT
    if !legacyIcon {
        guard iconName as? String == "AppIcon" else {
            throw BuildError("The helper bundle must declare CFBundleIconName as AppIcon.")
        }
        try validateAssetCatalog(assets)
    }
    if signed || release {
        guard info[testKey] as? Bool == false else { throw BuildError("A compile-only helper cannot be released or installed.") }
        let expression = release ? releaseSigningRequirement(generation: generation) : "anchor apple generic and identifier \"\(bundleID)\""
        var requirement: SecRequirement?
        var code: SecStaticCode?
        guard SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess,
              SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code,
              SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess else {
            throw BuildError(release ? "The release helper needs a valid Developer ID Application signature." :
                "The helper needs a valid Apple-issued signature.")
        }
        // The designated requirement names the generation, so permissions granted to this build skip older ones.
        var designated: SecRequirement?
        var text: CFString?
        guard SecCodeCopyDesignatedRequirement(code, [], &designated) == errSecSuccess, let designated,
              SecRequirementCopyString(designated, [], &text) == errSecSuccess,
              let text = text as String?, text.contains(#"info[\#(generationKey)] = "\#(generation)""#) else {
            throw BuildError("The helper's designated requirement must name its generation.")
        }
    }
    if release { try run("/usr/bin/xcrun", ["stapler", "validate", app.path]) }
}

func isCanonical(_ path: String) -> Bool {
    guard let resolved = realpath(path, nil) else { return false }
    defer { free(resolved) }
    return path == String(cString: resolved)
}

func createOutputDirectory(_ url: URL) throws {
    var info = stat()
    if lstat(url.path, &info) == 0 {
        guard info.st_mode & S_IFMT == S_IFDIR, isCanonical(url.path) else {
            throw BuildError("Unsafe output directory.")
        }
        return
    }
    guard errno == ENOENT, url.path != "/" else { throw BuildError("Unsafe output directory.") }
    try createOutputDirectory(url.deletingLastPathComponent())
    if mkdir(url.path, 0o700) != 0, errno != EEXIST { throw BuildError("Cannot create output directory.") }
}

func temporaryDirectory(_ path: String, failure: String) throws -> URL {
    var template = Array(path.utf8CString)
    return try template.withUnsafeMutableBufferPointer { buffer in
        guard let base = buffer.baseAddress, let temporary = mkdtemp(base) else { throw BuildError(failure) }
        return URL(fileURLWithPath: String(cString: temporary), isDirectory: true)
    }
}

func withPublication(_ output: URL, _ stageApp: (URL) throws -> Void) throws {
    guard output.lastPathComponent == appName else { throw BuildError("Expected output named \(appName).") }
    let parent = output.deletingLastPathComponent()
    try createOutputDirectory(parent)
    guard isCanonical(parent.path) else { throw BuildError("Unsafe output directory.") }
    let directory = open(parent.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard directory >= 0 else { throw BuildError("Unsafe output directory.") }
    defer { close(directory) }
    var pinned = stat()
    guard fstat(directory, &pinned) == 0, pinned.st_uid == getuid(), pinned.st_mode & 0o022 == 0 else {
        throw BuildError("Unsafe output directory.")
    }

    let lockName = ".rome-computer-use.lock"
    let lock = openat(directory, lockName, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard lock >= 0 else { throw BuildError("Unsafe build lock.") }
    defer { close(lock) }
    var lockInfo = stat()
    guard fstat(lock, &lockInfo) == 0, lockInfo.st_mode & (S_IFMT | 0o7777) == S_IFREG | 0o600,
          lockInfo.st_uid == getuid(), lockInfo.st_nlink == 1 else { throw BuildError("Unsafe build lock.") }
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw BuildError("Another helper build or install owns the output lock.") }

    let stage = try temporaryDirectory(parent.appendingPathComponent(".rome-computer-use.XXXXXX").path,
                                       failure: "Cannot stage the helper.")
    defer { try? files.removeItem(at: stage) }
    let candidate = stage.appendingPathComponent(appName, isDirectory: true)
    try stageApp(candidate)

    var live = stat(), liveLock = stat()
    guard lstat(parent.path, &live) == 0, live.st_dev == pinned.st_dev, live.st_ino == pinned.st_ino,
          live.st_uid == getuid(), live.st_mode & 0o022 == 0, isCanonical(parent.path),
          fstatat(directory, lockName, &liveLock, AT_SYMLINK_NOFOLLOW) == 0,
          liveLock.st_ino == lockInfo.st_ino, liveLock.st_dev == lockInfo.st_dev else {
        throw BuildError("The output directory or its build lock changed.")
    }
    let stageFD = openat(directory, stage.lastPathComponent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard stageFD >= 0 else { throw BuildError("The staging directory changed.") }
    defer { close(stageFD) }
    var candidateInfo = stat()
    guard fstatat(stageFD, appName, &candidateInfo, AT_SYMLINK_NOFOLLOW) == 0,
          candidateInfo.st_mode & (S_IFMT | 0o022) == S_IFDIR, candidateInfo.st_uid == getuid() else {
        throw BuildError("The staged helper is unsafe.")
    }

    var existing = stat()
    let flag: UInt32
    if fstatat(directory, appName, &existing, AT_SYMLINK_NOFOLLOW) == 0 {
        guard existing.st_uid == getuid(), existing.st_mode & (S_IFMT | 0o022) == S_IFDIR else {
            throw BuildError("The existing output is unsafe.")
        }
        flag = UInt32(RENAME_SWAP)
    } else {
        guard errno == ENOENT else { throw BuildError("Cannot inspect existing output.") }
        flag = UInt32(RENAME_EXCL)
    }
    guard renameatx_np(stageFD, appName, directory, appName, flag) == 0 else {
        throw BuildError("Cannot publish the app atomically (errno \(errno)).")
    }
}

// The helper's keychain access group is "<team>.<bundle ID>", so the profile's prefix must be the compiled team.
func applicationIdentifier(in profile: [String: Any], team: String) throws -> String {
    let failure = BuildError("The macOS provisioning profile must authorize \(team).\(bundleID).")
    guard let platforms = profile["Platform"] as? [String], platforms.contains("OSX"),
          let entitlements = profile["Entitlements"] as? [String: Any],
          let appID = entitlements["com.apple.application-identifier"] as? String,
          let separator = appID.firstIndex(of: "."), appID[..<separator] == team else { throw failure }
    let app = appID[appID.index(after: separator)...]
    guard app == bundleID || app == "*" else { throw failure }
    return team + "." + bundleID
}

func build(_ output: URL, selfTest: Bool, identity: String?, profile: String?, team: String?, iconPath: String?,
           assetsPath: String?) throws {
    guard selfTest ? identity == nil && profile == nil : identity != nil && identity != "-" && identity != "" else {
        throw BuildError("Choose either --self-test-build or an Apple code-signing --identity.")
    }
    guard team.map(validTeam) ?? true else { throw BuildError("--team takes a 10-character Apple team ID.") }
    let icons = repository.appendingPathComponent("packages/desktop/build", isDirectory: true)
    let icon = iconPath.map { URL(fileURLWithPath: $0) } ?? icons.appendingPathComponent("icon.icns")
    let assets = assetsPath.map { URL(fileURLWithPath: $0) } ?? icons.appendingPathComponent("Assets.car")
    try validateIcon(icon)
    try validateAssetCatalog(assets)
    try withPublication(output) { app in
        try files.createDirectory(at: executable(app).deletingLastPathComponent(), withIntermediateDirectories: true)
        try files.createDirectory(at: bundleIcon(app).deletingLastPathComponent(), withIntermediateDirectories: true)
        try files.copyItem(at: icon, to: bundleIcon(app))
        try files.copyItem(at: assets, to: assetCatalog(app))
        try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: assetCatalog(app).path)
        var info = try plist(native.appendingPathComponent("Info.plist"))
        info[testKey] = selfTest
        let metadata = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
        try metadata.write(to: infoPlist(app), options: .atomic)

        var sources = try files.contentsOfDirectory(at: native, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "swift" }.map(\.path).sorted()
        // A local signing team replaces the compiled constant. The helper never reads its team at runtime.
        if let team {
            let teamSource = app.deletingLastPathComponent().appendingPathComponent("HelperTeam.swift")
            try Data("let helperTeam = \"\(team)\"\n".utf8).write(to: teamSource)
            sources = sources.map { URL(fileURLWithPath: $0).lastPathComponent == "HelperTeam.swift" ? teamSource.path : $0 }
        }
        var args = ["swiftc", "-O", "-swift-version", "5", "-target", "arm64-apple-macosx14.0"]
        if selfTest {
            args += ["-D", "SELF_TEST_BUILD"]
            let fixtures = try files.contentsOfDirectory(at: native.appendingPathComponent("fixtures"), includingPropertiesForKeys: nil)
                .filter { $0.pathExtension == "json" }
            for fixture in fixtures {
                try files.copyItem(at: fixture, to: bundleIcon(app).deletingLastPathComponent().appendingPathComponent(fixture.lastPathComponent))
            }
        }
        try run("/usr/bin/xcrun", args + sources + ["-o", executable(app).path])
        if let identity {
            let generation = try require(info[generationKey] as? String, "The helper's Info.plist lacks \(generationKey).")
            var signing = ["--force", "--options", "runtime", "--timestamp", "--sign", identity,
                           "--requirements", "=designated => " + designatedRequirement(team: team ?? releaseTeam, generation: generation)]
            if let profile {
                let embedded = try embedProfile(URL(fileURLWithPath: profile), in: app)
                let stage = app.deletingLastPathComponent()
                let decoded = stage.appendingPathComponent("profile.plist")
                try run("/usr/bin/security", ["cms", "-D", "-i", embedded.path, "-o", decoded.path])
                let key = "com.apple.application-identifier"
                let appID = try applicationIdentifier(in: plist(decoded), team: team ?? releaseTeam)
                let path = stage.appendingPathComponent("entitlements.plist")
                let data = try PropertyListSerialization.data(fromPropertyList: [key: appID], format: .xml, options: 0)
                try data.write(to: path)
                signing += ["--entitlements", path.path]
            }
            try run("/usr/bin/codesign", signing + [app.path])
        }
        try validate(app, signed: !selfTest)
    }
}

/// Copies the provisioning profile into the bundle, readable by everyone. Xcode stores profiles
/// with mode 0600, and the Rome app ships the helper as a template that other users must read.
func embedProfile(_ profile: URL, in app: URL) throws -> URL {
    let embedded = app.appendingPathComponent("Contents/embedded.provisionprofile")
    try files.copyItem(at: profile, to: embedded)
    try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: embedded.path)
    return embedded
}

func require<T>(_ value: T?, _ message: String) throws -> T {
    guard let value else { throw BuildError(message) }
    return value
}

func test(_ app: URL) throws {
    try validate(app)
    try run(executable(app).path, ["--self-test"])
    func rejects(_ message: String, _ action: () throws -> Void) throws {
        do { try action() }
        catch let error as BuildError where error.description == message { return }
        throw BuildError("Expected failure: \(message)")
    }
    func profile(_ id: String, platform: String = "OSX") -> [String: Any] {
        ["Platform": [platform], "Entitlements": ["com.apple.application-identifier": id]]
    }
    let explicitID = "TESTTEAM00.\(bundleID)"
    guard try applicationIdentifier(in: profile(explicitID), team: "TESTTEAM00") == explicitID,
          try applicationIdentifier(in: profile("TESTTEAM00.*"), team: "TESTTEAM00") == explicitID else {
        throw BuildError("Expected a concrete helper application identifier.")
    }
    for invalid in [profile("TESTTEAM00.com.example.other"), profile("TESTTEAM00.*", platform: "iOS"), profile(".*"),
                    profile("OTHERTEAM0.\(bundleID)"), profile("TESTTEAM00.com.rome.computer-use")] {
        try rejects("The macOS provisioning profile must authorize TESTTEAM00.\(bundleID).") {
            _ = try applicationIdentifier(in: invalid, team: "TESTTEAM00")
        }
    }
    guard validTeam(releaseTeam), !validTeam("4ywxb26f39"), !validTeam("4YWXB26F3"), !validTeam("4YWXB26F39\""),
          designatedRequirement(team: releaseTeam, generation: "1") ==
            #"identifier "com.rome.computer-use.helper" and anchor apple generic and certificate leaf[subject.OU] = "4YWXB26F39" and info[RomeHelperGeneration] = "1""# else {
        throw BuildError("Expected the helper's designated requirement to name its team and generation.")
    }
    let root = try temporaryDirectory("/private/tmp/rome-native-build.XXXXXX", failure: "Cannot make test directory.")
    defer { try? files.removeItem(at: root) }
    let privateProfile = root.appendingPathComponent("private.provisionprofile")
    try Data("profile".utf8).write(to: privateProfile)
    try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: privateProfile.path)
    let profileBundle = root.appendingPathComponent("profile-test.app/Contents", isDirectory: true)
    try files.createDirectory(at: profileBundle, withIntermediateDirectories: true)
    let embeddedProfile = try embedProfile(privateProfile, in: profileBundle.deletingLastPathComponent())
    guard (try files.attributesOfItem(atPath: embeddedProfile.path)[.posixPermissions] as? NSNumber)?.intValue == 0o644 else {
        throw BuildError("Expected the embedded provisioning profile to be readable by everyone.")
    }
    try testNodeClient(app, state: root)
    let installed = root.appendingPathComponent(appName, isDirectory: true)
    try rejects("The arm64 helper app or its executable is missing.") { try validate(installed, release: true) }
    try rejects("A compile-only helper cannot be released or installed.") { try validate(app, release: true) }
    try withPublication(installed) { candidate in
        try rejects("Another helper build or install owns the output lock.") {
            try withPublication(installed) { _ in throw BuildError("Unexpected competing publication.") }
        }
        try files.copyItem(at: app, to: candidate)
        let icon = bundleIcon(candidate)
        try files.moveItem(at: icon, to: icon.appendingPathExtension("fixture"))
        try rejects("Missing Rome icon at \(icon.path).") { try validate(candidate) }
        try files.moveItem(at: icon.appendingPathExtension("fixture"), to: icon)
        let assets = assetCatalog(candidate)
        let fixture = assets.appendingPathExtension("fixture")
        try files.moveItem(at: assets, to: fixture)
        try rejects("Missing Rome asset catalog at \(assets.path).") { try validate(candidate) }
        try Data(repeating: 0, count: 64).write(to: assets)
        try rejects("Invalid Rome asset catalog at \(assets.path).") { try validate(candidate) }
        _ = try files.replaceItemAt(assets, withItemAt: fixture)
    }
    try validate(installed)
    try rejects("staging failed") {
        try withPublication(installed) { _ in throw BuildError("staging failed") }
    }
    try validate(installed)
    try withPublication(installed) { candidate in
        try files.copyItem(at: app, to: candidate)
        var info = try plist(infoPlist(candidate))
        info[testKey] = false
        let data = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
        try data.write(to: infoPlist(candidate), options: .atomic)
    }
    try rejects("The release helper needs a valid Developer ID Application signature.") { try validate(installed, release: true) }
    print("Bundle checks passed (icon, profile authorization, designated requirement, build lock, staging, atomic replacement, absent and unsigned release rejection).")
}

// A Node client speaks protocol 2 to a helper serving the fixture state on a real socket.
func testNodeClient(_ app: URL, state: URL) throws {
    let source = #"""
        import assert from 'node:assert/strict';
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        import { existsSync, mkdirSync } from 'node:fs';
        import { createConnection } from 'node:net';
        import { setTimeout as delay } from 'node:timers/promises';

        const [executable, root] = process.argv.slice(1);
        const run = root + '/run';
        mkdirSync(run, { mode: 0o700 });
        const socketPath = run + '/helper.sock';
        const helper = spawn(executable, ['--self-test-server', run, 'any-caller'], { stdio: 'inherit' });
        const exited = once(helper, 'exit');
        exited.catch(() => {});
        const timeout = setTimeout(() => helper.kill('SIGKILL'), 8_000);

        async function connect() {
          for (let attempt = 0; attempt < 300; attempt++) {
            if (existsSync(socketPath)) {
              const socket = createConnection(socketPath);
              try {
                await once(socket, 'connect');
                return socket;
              } catch (error) {
                socket.destroy();
                if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
              }
            }
            await delay(10);
          }
          throw new Error('Connect to helper.');
        }

        function client(socket) {
          let buffer = Buffer.alloc(0);
          const waiting = [];
          const frames = [];
          let ended = false;
          socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 8 && buffer.length >= 8 + buffer.readUInt32BE(0) + buffer.readUInt32BE(4)) {
              const length = buffer.readUInt32BE(0);
              frames.push(JSON.parse(buffer.subarray(8, 8 + length)));
              buffer = buffer.subarray(8 + length + buffer.readUInt32BE(4));
            }
            while (frames.length && waiting.length) waiting.shift()(frames.shift());
          });
          socket.on('close', () => { ended = true; while (waiting.length) waiting.shift()(null); });
          return {
            send(message) {
              const body = Buffer.from(JSON.stringify(message));
              const header = Buffer.alloc(8);
              header.writeUInt32BE(body.length);
              socket.write(Buffer.concat([header, body]));
            },
            next() {
              if (frames.length) return Promise.resolve(frames.shift());
              if (ended) return Promise.resolve(null);
              return new Promise((resolve) => waiting.push(resolve));
            },
          };
        }

        try {
          const old = client(await connect());
          old.send({ v: 1, id: 'old', method: 'hello', params: {} });
          assert.deepEqual(await old.next(), {
            v: 2, id: 'old', ok: false, error: { code: 'upgrade_required', helperProtocol: 2, update: 'caller' },
          });
          assert.equal(await old.next(), null, 'The helper closes an old caller.');

          const peer = client(await connect());
          peer.send({ v: 2, id: 'h', method: 'hello', params: { protocol: 2, caller: { kind: 'cli', version: '0.2.0' } } });
          const hello = await peer.next();
          assert.equal(hello.ok, true);
          assert.equal(hello.result.via, 'any_caller');
          assert.match(hello.result.stopMark, /^[A-Za-z0-9_-]{22}$/);
          peer.send({ v: 2, id: 's', method: 'state' });
          const state = await peer.next();
          assert.deepEqual(state.result, {
            switch: true, allowAnyCaller: true, permissions: { accessibility: true, screenRecording: true },
            lease: 'idle', stopMark: hello.result.stopMark,
          });
          const lease = { chat: 'chat-1', turn: 'turn-1', message: 'message-1', mark: hello.result.stopMark };
          peer.send({ v: 2, id: 'w', method: 'windows', params: { lease } });
          assert.deepEqual((await peer.next()).error, { code: 'desktop_disabled' });
          peer.send({ v: 2, id: 'r', method: 'release', params: { lease } });
          assert.deepEqual((await peer.next()).result, { released: true });
          helper.kill('SIGTERM');
          assert.deepEqual(await exited, [0, null]);
          assert.equal(existsSync(socketPath), false, 'The helper removes its socket.');
          console.log(`Node ${process.versions.node} spoke protocol 2 to the helper.`);
        } finally {
          clearTimeout(timeout);
          if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
          await exited.catch(() => {});
        }
        """#
    try run("/usr/bin/env", ["node", "--input-type=module", "-e", source, executable(app).path, state.path])
}

func main() throws {
    var args = Array(CommandLine.arguments.dropFirst())
    guard !args.isEmpty else { throw BuildError("Usage: computer-use.swift build|verify|install|test [--app PATH]") }
    let command = args.removeFirst()
    var options: [String: String] = [:]
    var flags = Set<String>()
    while let option = args.first {
        args.removeFirst()
        if ["--self-test-build", "--release"].contains(option), flags.insert(option).inserted { continue }
        guard ["--app", "--source", "--identity", "--provisioning-profile", "--team", "--icon", "--assets-car"].contains(option),
              options[option] == nil,
              let value = args.first, !value.hasPrefix("--") else { throw BuildError("Invalid option \(option).") }
        options[option] = value
        args.removeFirst()
    }
    let output = options["--app"].map { URL(fileURLWithPath: $0) } ??
        repository.appendingPathComponent(".scratch/rome-node-native/\(appName)", isDirectory: true)
    let buildOptions = Set(options.keys).subtracting(["--app"])
    switch command {
    case "build" where buildOptions.isSubset(of: ["--identity", "--provisioning-profile", "--team", "--icon", "--assets-car"]) &&
        flags.isSubset(of: ["--self-test-build"]):
        try build(output, selfTest: flags.contains("--self-test-build"), identity: options["--identity"],
                  profile: options["--provisioning-profile"], team: options["--team"], iconPath: options["--icon"],
                  assetsPath: options["--assets-car"])
        print(output.path)
    case "verify" where buildOptions.isEmpty && (flags.isEmpty || flags == ["--release"] || flags == ["--self-test-build"]):
        try validate(output, signed: !flags.contains("--self-test-build"), release: flags.contains("--release"))
        print("Verified \(output.path).")
    case "install" where buildOptions == ["--source"] && flags.isEmpty:
        guard let source = options["--source"] else { throw BuildError("Pass --source PATH.") }
        let app = URL(fileURLWithPath: source)
        try validate(app, signed: true, allowLegacyIcon: true)
        try withPublication(output) { candidate in
            try files.copyItem(at: app, to: candidate)
            try validate(candidate, signed: true, allowLegacyIcon: true)
        }
    case "test" where buildOptions.isEmpty && flags.isEmpty:
        try test(output)
    default:
        throw BuildError("Invalid command or options.")
    }
}

do { try main() }
catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
