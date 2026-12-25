import CoreGraphics
import CryptoKit
import Darwin
import Foundation
import ImageIO
import Security
import Testing
import UniformTypeIdentifiers
@testable import RemiKit
@testable import RemiPush

/// End-to-end Store + production native caller + real source `ImageStagingService` /
/// `ImageInsertionCoordinator` + inert PTY suite for direct Claude image paste and attach (#1313).
@Suite(.serialized) struct DirectClaudeImageSourceTests {
    // MARK: - J12 Media Normalization & Bounds Controls (macOS & iOS)

    @Test func j12NormalizerRejectsEmptyUnsupportedCorruptAndOversizeRawInputs() throws {
        #expect(throws: RemiImageNormalizer.Failure.empty) {
            _ = try RemiImageNormalizer.normalize(data: Data())
        }
        #expect(throws: RemiImageNormalizer.Failure.unsupportedFormat) {
            _ = try RemiImageNormalizer.normalize(data: Data("not an image at all".utf8))
        }
        // Truncated PNG signature only.
        #expect(throws: RemiImageNormalizer.Failure.corruptImage) {
            _ = try RemiImageNormalizer.normalize(
                data: Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]),
                sourceContentType: .png
            )
        }
        // Reject SVG / GIF / non-allowlisted formats.
        #expect(throws: RemiImageNormalizer.Failure.unsupportedFormat) {
            _ = try RemiImageNormalizer.normalize(
                data: Data("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".utf8),
                sourceContentType: .svg
            )
        }
        // Reject raw input exceeding the pre-decode cap before ImageIO decoding.
        let oversizedRaw = Data(count: RemiImageNormalizer.maxRawInputBytes + 1)
        #expect(throws: RemiImageNormalizer.Failure.tooLarge) {
            _ = try RemiImageNormalizer.normalize(data: oversizedRaw, sourceContentType: .png)
        }
    }

    @Test func j12NormalizerPreservesCleanPNGAndStripsGPSFromJPEGAndTranscodesHEIC() throws {
        // 1. Clean PNG stays verbatim with exact digest and no transformation banner.
        let cleanPNG = try Self.makeRasterImage(width: 16, height: 16, type: .png, includeGPS: false)
        let pngResult = try RemiImageNormalizer.normalize(data: cleanPNG, sourceContentType: .png)
        #expect(pngResult.mediaType == .png)
        #expect(pngResult.data == cleanPNG)
        #expect(pngResult.digest == Data(SHA256.hash(data: cleanPNG)))
        #expect(pngResult.transformations.isEmpty)

        // 2. JPEG with GPS location dictionary strips GPS and reports visible transformation.
        let gpsJPEG = try Self.makeRasterImage(width: 24, height: 24, type: .jpeg, includeGPS: true)
        let jpegResult = try RemiImageNormalizer.normalize(data: gpsJPEG, sourceContentType: .jpeg)
        #expect(jpegResult.mediaType == .jpeg)
        #expect(jpegResult.transformations.contains("Removed location metadata"))
        let strippedSource = try #require(CGImageSourceCreateWithData(jpegResult.data as CFData, nil))
        let strippedProps = try #require(
            CGImageSourceCopyPropertiesAtIndex(strippedSource, 0, nil) as? [CFString: Any]
        )
        #expect(strippedProps[kCGImagePropertyGPSDictionary] == nil)

        // 3. HEIC with GPS transcodes to JPEG, strips GPS, and reports both transformations.
        if let heicWithGPS = try? Self.makeRasterImage(width: 24, height: 24, type: .heic, includeGPS: true) {
            let heicResult = try RemiImageNormalizer.normalize(data: heicWithGPS, sourceContentType: .heic)
            #expect(heicResult.mediaType == .jpeg)
            #expect(heicResult.transformations.contains("Converted HEIC to JPEG"))
            #expect(heicResult.transformations.contains("Removed location metadata"))
            let heicOutSource = try #require(CGImageSourceCreateWithData(heicResult.data as CFData, nil))
            let heicOutProps = try #require(
                CGImageSourceCopyPropertiesAtIndex(heicOutSource, 0, nil) as? [CFString: Any]
            )
            #expect(heicOutProps[kCGImagePropertyGPSDictionary] == nil)
        }

        // 4. Oversize side (> 8,192 px) is downscaled within host bounds with visible transformation.
        let tallPNG = try Self.makeRasterImage(width: 8_300, height: 8, type: .png, includeGPS: false)
        let scaled = try RemiImageNormalizer.normalize(data: tallPNG, sourceContentType: .png)
        #expect(scaled.pixelWidth <= RemiImageNormalizer.maxOutputSidePixels)
        #expect(scaled.pixelHeight <= RemiImageNormalizer.maxOutputSidePixels)
        #expect(scaled.byteLength <= ImageStagingLimits.imageBytes)
        #expect(scaled.transformations.contains("Resized to fit 10 MiB limit"))
    }

    private static func makeRasterImage(
        width: Int,
        height: Int,
        type: UTType,
        includeGPS: Bool
    ) throws -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw POSIXError(.EIO)
        }
        ctx.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1.0))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        guard let image = ctx.makeImage() else { throw POSIXError(.EIO) }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            out as CFMutableData,
            type.identifier as CFString,
            1,
            nil
        ) else {
            throw POSIXError(.ENOTSUP)
        }
        var properties: [CFString: Any] = [:]
        if includeGPS {
            properties[kCGImagePropertyGPSDictionary] = [
                kCGImagePropertyGPSLatitude: 37.7749,
                kCGImagePropertyGPSLatitudeRef: "N",
                kCGImagePropertyGPSLongitude: 122.4194,
                kCGImagePropertyGPSLongitudeRef: "W",
            ]
        }
        CGImageDestinationAddImage(dest, image, properties.isEmpty ? nil : properties as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { throw POSIXError(.EIO) }
        return out as Data
    }

    // MARK: - Live Source Hub + Child WSS Store Controls (macOS)

    #if os(macOS) && DEBUG
    private enum FixtureError: Error { case deadline, processExited }

    private final class UncheckedBox<Value>: @unchecked Sendable {
        let value: Value
        init(_ value: Value) { self.value = value }
    }

    private final class IsolatedImageFixture: @unchecked Sendable {
        let process: Process
        let workDir: URL
        let input: FileHandle
        let output: FileHandle
        let errors: FileHandle
        let logURL: URL
        let rootPort: Int
        let childPort: Int
        let sessionID: String
        let bindingID: String
        let publicKey: String
        let certPath: String

        init(clientPublicKey: String, mode: String = "hub-and-child") async throws {
            let testsDir = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent()
                .deletingLastPathComponent()
            let script = testsDir.appendingPathComponent("Integration/image-staging-source-fixture.ts")
            let directory = FileManager.default.temporaryDirectory
                .appendingPathComponent("remi-direct-image-e2e-\(UUID())")
            try FileManager.default.createDirectory(
                at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            let bin = directory.appendingPathComponent("bin")
            try FileManager.default.createDirectory(
                at: bin, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            for name in ["claude", "codex"] {
                let path = bin.appendingPathComponent(name)
                try Data("#!/bin/sh\nexit 88\n".utf8).write(to: path)
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: path.path)
            }
            let inherited = (ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin")
                .split(separator: ":").filter { $0.hasPrefix("/") }.joined(separator: ":")
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            proc.arguments = [
                ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"] ?? "bun",
                script.path,
                clientPublicKey,
                mode,
            ]
            proc.currentDirectoryURL = directory
            proc.environment = [
                "HOME": directory.path,
                "REMI_HOME": directory.appendingPathComponent("state").path,
                "PATH": bin.path + ":" + inherited,
                "TMPDIR": FileManager.default.temporaryDirectory.path,
            ]
            let inPipe = Pipe()
            let outPipe = Pipe()
            guard fcntl(inPipe.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else {
                throw POSIXError(.EIO)
            }
            let log = directory.appendingPathComponent("fixture.log")
            FileManager.default.createFile(atPath: log.path, contents: nil)
            let errHandle = try FileHandle(forWritingTo: log)
            proc.standardInput = inPipe
            proc.standardOutput = outPipe
            proc.standardError = errHandle
            try proc.run()

            self.process = proc
            self.workDir = directory
            self.input = inPipe.fileHandleForWriting
            self.output = outPipe.fileHandleForReading
            self.errors = errHandle
            self.logURL = log

            let line = try await Self.readLine(outPipe.fileHandleForReading)
            let ready = try #require(JSONSerialization.jsonObject(with: line) as? [String: Any])
            self.rootPort = try #require(ready["rootPort"] as? Int)
            self.childPort = try #require(ready["port"] as? Int)
            self.sessionID = try #require(ready["sessionId"] as? String)
            self.bindingID = try #require(ready["bindingId"] as? String)
            self.publicKey = try #require(ready["publicKey"] as? String)
            self.certPath = try #require(ready["certPath"] as? String)
        }

        func command(_ line: String) async throws -> [String: Any] {
            try input.write(contentsOf: Data((line + "\n").utf8))
            let data = try await Self.readLine(output)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        func stats() async throws -> [String: Any] {
            try await command("stats")
        }

        func stop() async {
            if process.isRunning {
                try? input.write(contentsOf: Data("stop\n".utf8))
            }
            try? input.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(8))
            while process.isRunning, ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(20))
            }
            if process.isRunning { process.terminate() }
            let end = ContinuousClock.now.advanced(by: .seconds(3))
            while process.isRunning, ContinuousClock.now < end {
                try? await Task.sleep(for: .milliseconds(20))
            }
            try? errors.close()
            try? FileManager.default.removeItem(at: workDir)
        }

        private static func readLine(_ handle: FileHandle) async throws -> Data {
            let box = UncheckedBox(handle)
            return try await withCheckedThrowingContinuation { continuation in
                DispatchQueue.global(qos: .utility).async {
                    do {
                        var data = Data()
                        while data.count < 8192, let part = try box.value.read(upToCount: 1), let byte = part.first {
                            if byte == 10 {
                                continuation.resume(returning: data)
                                return
                            }
                            data.append(byte)
                        }
                        continuation.resume(throwing: FixtureError.deadline)
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
            }
        }
    }

    private final class OwnedMultiRelayCA: NSObject, URLSessionDelegate, @unchecked Sendable {
        let certificates: [SecCertificate]

        init(paths: [String]) throws {
            var loaded: [SecCertificate] = []
            for path in paths {
                let pem = try String(contentsOfFile: path, encoding: .utf8)
                let text = pem.replacingOccurrences(of: "-----BEGIN CERTIFICATE-----", with: "")
                    .replacingOccurrences(of: "-----END CERTIFICATE-----", with: "")
                    .components(separatedBy: .whitespacesAndNewlines).joined()
                let bytes = try #require(Data(base64Encoded: text))
                loaded.append(try #require(SecCertificateCreateWithData(nil, bytes as CFData)))
            }
            self.certificates = loaded
        }

        func urlSession(
            _ session: URLSession,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  challenge.protectionSpace.host == "127.0.0.1",
                  let trust = challenge.protectionSpace.serverTrust
            else {
                completionHandler(.cancelAuthenticationChallenge, nil)
                return
            }
            guard SecTrustSetAnchorCertificates(trust, certificates as CFArray) == errSecSuccess,
                  SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
                  SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, "127.0.0.1" as CFString)) == errSecSuccess,
                  SecTrustEvaluateWithError(trust, nil)
            else {
                completionHandler(.cancelAuthenticationChallenge, nil)
                return
            }
            completionHandler(.useCredential, URLCredential(trust: trust))
        }
    }

    private final class IsolatedStoreEnv {
        let tempDir: URL
        let imageParent: URL
        let profileDir: URL
        let keychainBackend: TestImageKeychainBackend
        let keychainService: String
        let keychainAccount: String
        let session: URLSession?
        let store: MachineStore

        @MainActor
        convenience init(identity: ClientIdentity, certPath: String?, useOwnedFixtureControl: Bool = true) throws {
            try self.init(
                identity: identity,
                certPaths: certPath.map { [$0] } ?? [],
                useOwnedFixtureControl: useOwnedFixtureControl
            )
        }

        @MainActor
        init(identity: ClientIdentity, certPaths: [String], useOwnedFixtureControl: Bool = true) throws {
            let temp = FileManager.default.temporaryDirectory
                .appendingPathComponent("remi-direct-image-store-\(UUID())")
            let profile = temp.appendingPathComponent("profiles")
            let imgParent = temp.appendingPathComponent("image-root-parent")
            let imgRoot = imgParent.appendingPathComponent("images")
            try FileManager.default.createDirectory(at: profile, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try FileManager.default.createDirectory(at: imgRoot, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            self.tempDir = temp
            self.profileDir = profile
            self.imageParent = imgParent
            self.keychainBackend = TestImageKeychainBackend()
            self.keychainService = "live.yooz.remi.tests.direct-image.\(UUID().uuidString)"
            self.keychainAccount = UUID().uuidString

            let urlSession: URLSession?
            if certPaths.count == 1 {
                let ca = try OwnedRelayCA(path: certPaths[0])
                urlSession = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            } else if !certPaths.isEmpty {
                let ca = try OwnedMultiRelayCA(paths: certPaths)
                urlSession = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            } else {
                urlSession = nil
            }
            self.session = urlSession

            let store = MachineStore(profiles: [], identity: identity, clientVersion: "test", clientId: "direct-image-test")
            store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: profile))
            if let urlSession {
                store.useOwnedTestSession(urlSession)
                store.ownedSecureFixtureAdmissionControl = useOwnedFixtureControl
            }
            let backend = self.keychainBackend
            let service = self.keychainService
            let account = self.keychainAccount
            store.imageStorageFactory = {
                try Self.openStorageHandle(parent: imgParent, root: imgRoot, backend: backend, service: service, account: account)
            }
            self.store = store
        }

        static func openStorageHandle(
            parent: URL,
            root: URL,
            backend: TestImageKeychainBackend,
            service: String,
            account: String
        ) throws -> ImageAttachmentStorageHandle {
            let parentFD = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
            let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
            guard parentFD >= 0, rootFD >= 0 else {
                if parentFD >= 0 { close(parentFD) }
                if rootFD >= 0 { close(rootFD) }
                throw POSIXError(.EIO)
            }
            defer { close(parentFD); close(rootFD) }
            let lease = try ImageDirectoryLease(parent: parentFD, rootName: "images", directory: rootFD)
            let keys = ImageInstallationKeyStore(
                lease: lease,
                accessGroup: "9DQ459HAZB.live.yooz.remi",
                service: service,
                account: account,
                operations: backend.operations
            )
            return ImageAttachmentStorageHandle(lease: lease, keys: keys)
        }

        @MainActor
        func cleanup() {
            let open = Array(store.connections.values), session = session
            store.stop()
            // A connection between two attempts would open its next socket on an invalidated session,
            // which ends the whole test process.
            Task {
                for connection in open { await connection.stop() }
                session?.invalidateAndCancel()
            }
            _ = keychainBackend.delete([
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: keychainService,
                kSecAttrAccount as String: keychainAccount,
            ])
            try? FileManager.default.removeItem(at: tempDir)
        }
    }

    private static func repoImageData(_ filename: String) throws -> Data {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try Data(contentsOf: repoRoot.appendingPathComponent("packages/shared/tests/fixtures/image-staging/\(filename)"))
    }

    @MainActor
    private static func waitUntil(_ seconds: Int = 15, _ predicate: @MainActor () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while ContinuousClock.now < deadline {
            if predicate() { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        throw FixtureError.deadline
    }

    @MainActor
    @Test(arguments: [("fixture.png", UTType.png), ("fixture.jpg", UTType.jpeg)])
    func productionStoreStagesAddsWithoutEnterAndSendsImageOnlyOnce(_ input: (String, UTType)) async throws {
        let (filename, type) = input
        let bytes = try Self.repoImageData(filename)
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)

            // 1. Empty Send before any image is blocked (preserves text-only validation).
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            let sentBeforeImage = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: fixture.bindingID
            )
            #expect(!sentBeforeImage)
            #expect(try await fixture.stats()["inputs"] as? Int == 0)

            // 2. Stage image: digest-verified upload, zero insertion, zero PTY bytes, zero Send.
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: type)
            guard case .staged(let stagedExpiry) = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected staged state, got \(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase)")
                await fixture.stop()
                return
            }
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            let afterStage = try await fixture.stats()
            #expect(afterStage["begins"] as? Int == 1)
            #expect(afterStage["staged"] as? Int == 1)
            #expect(afterStage["insertions"] as? Int == 0)
            #expect(afterStage["outputBytes"] as? Int == 0)
            #expect(afterStage["inputs"] as? Int == 0)

            // Empty Send while only staged (before Add) is still blocked.
            let sentWhileStaged = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: fixture.bindingID
            )
            #expect(!sentWhileStaged)
            #expect(try await fixture.stats()["inputs"] as? Int == 0)

            // 3. Explicit Add to draft: one no-Enter literal reference write.
            let draft = store.drafts[store.sessionKey(machineID: machineID, sessionID: fixture.sessionID)]
            let tappedBefore = try #require(draft.beginSend("tapped before the image was added"))
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .inserted(expiry: stagedExpiry))
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).requiresClearConfirmation)
            #expect(store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            let afterAdd = try await fixture.stats()
            #expect(afterAdd["insertions"] as? Int == 1)
            #expect(afterAdd["referenceOnly"] as? Bool == true)
            #expect(afterAdd["containsNewline"] as? Bool == false)
            #expect(afterAdd["inputs"] as? Int == 0)

            // Any text would take the image along now, so one that was tapped without it stays here.
            #expect(await !store.send(tappedBefore, claudeSessionId: fixture.bindingID))
            draft.endSend(tappedBefore, taken: false)
            #expect(store.latestOperationError == ComposerNotice.refused(.attachmentUnavailable).sentence)
            #expect(store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            #expect(try await fixture.stats()["wireInputs"] as? Int == 0)
            draft.text = ""

            // Repeat tap on Add to draft must be a no-op (zero extra insertion).
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            #expect(try await fixture.stats()["insertions"] as? Int == 1)

            // 4. Separate explicit image-only Send: fires once, only after user action.
            let sentOnce = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: fixture.bindingID
            )
            #expect(sentOnce)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .sendRequested(expiry: stagedExpiry))
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            let sendDeadline = ContinuousClock.now.advanced(by: .seconds(5))
            var afterSend = try await fixture.stats()
            while (afterSend["containsNewline"] as? Bool != true || afterSend["inputs"] as? Int != 1)
                && ContinuousClock.now < sendDeadline {
                try await Task.sleep(for: .milliseconds(25))
                afterSend = try await fixture.stats()
            }
            #expect(afterSend["inputs"] as? Int == 1)
            #expect(afterSend["emptyInputs"] as? Int == 1)
            #expect(afterSend["containsNewline"] as? Bool == true)
            #expect(afterSend["referenceSubmitted"] as? Bool == true)

            // Repeat empty and nonempty Send while `.sendRequested` must both be blocked until confirmed Clear Status.
            let sentTwice = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: fixture.bindingID
            )
            #expect(!sentTwice)
            let captionBeforeClear = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "caption must wait for confirmed clear",
                claudeSessionId: fixture.bindingID
            )
            #expect(!captionBeforeClear)
            let afterSecondSend = try await fixture.stats()
            #expect(afterSecondSend["wireInputs"] as? Int == 1)
            #expect(afterSecondSend["inputs"] as? Int == 1)
            #expect(afterSecondSend["emptyInputs"] as? Int == 1)

            // Clearing without confirmation is refused when a possible reference exists; confirmed clear succeeds.
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: false)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase != .idle)
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: true)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .idle)

            // Ordinary text chat works cleanly after confirmed Clear Status (text regression control).
            let textSent = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "ordinary text still works",
                claudeSessionId: fixture.bindingID
            )
            #expect(textSent)
            let textDeadline = ContinuousClock.now.advanced(by: .seconds(5))
            var afterText = try await fixture.stats()
            while (afterText["inputs"] as? Int ?? 0) < 2 && ContinuousClock.now < textDeadline {
                try await Task.sleep(for: .milliseconds(25))
                afterText = try await fixture.stats()
            }
            #expect(afterText["inputs"] as? Int == 2)
            #expect(afterText["emptyInputs"] as? Int == 1)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func heldPromptStaleBindingAndSocketLossBlockImageOnlySendWithZeroExtraPTYEffect() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)

            // Stage PNG, then hold a prompt on the daemon before Add.
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .staged = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected staged")
                await fixture.stop()
                return
            }

            _ = try await fixture.command("hold-prompt")
            try await Self.waitUntil(10) {
                !(store.machines.first?.questions.isEmpty ?? true)
            }
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            guard case .insertionRefused(_, _, let canRetry) = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected insertionRefused on held prompt, got \(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase)")
                await fixture.stop()
                return
            }
            #expect(canRetry)
            #expect(try await fixture.stats()["outputBytes"] as? Int == 0)
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))

            // Release prompt, clear pre-effect refusal, perform a fresh human retry -> stage + Add succeeds.
            _ = try await fixture.command("release-prompt")
            try await Self.waitUntil(10) {
                store.machines.first?.questions.isEmpty ?? false
            }
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: false)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .idle)

            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            guard case .inserted = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected inserted on fresh retry")
                await fixture.stop()
                return
            }
            #expect(store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))

            // Held prompt arriving AFTER insertion blocks image-only Send (zero Send).
            _ = try await fixture.command("hold-prompt")
            try await Self.waitUntil(10) { !(store.machines.first?.questions.isEmpty ?? true) }
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            let sentWhilePromptHeld = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: fixture.bindingID
            )
            #expect(!sentWhilePromptHeld)
            #expect(try await fixture.stats()["inputs"] as? Int == 0)
            _ = try await fixture.command("release-prompt")
            try await Self.waitUntil(10) { store.machines.first?.questions.isEmpty ?? false }

            // Force ACTUAL child socket loss while `.inserted`: retires draft and blocks both empty & text Send.
            let disconnectResp = try await fixture.command("disconnect-child")
            #expect(disconnectResp["disconnected"] as? Bool == true)
            try await Self.waitUntil(10) {
                if case .uncertain = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase {
                    return true
                }
                return false
            }
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            let sentAfterDisconnect = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: nil
            )
            #expect(!sentAfterDisconnect)
            let textBlockedAfterDisconnect = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "text must not bypass uncertain reference"
            )
            #expect(!textBlockedAfterDisconnect)
            let afterDisconnect = try await fixture.stats()
            #expect(afterDisconnect["wireInputs"] as? Int == 0)
            #expect(afterDisconnect["inputs"] as? Int == 0)

            // Wait for reconnect, clear confirmed-possible-reference status, stage + insert again,
            // then test binding rotation after insertion (zero wire + zero PTY).
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: true)
            try await Self.waitUntil(20) {
                store.imageAttachmentBlock(machineID: machineID, sessionID: fixture.sessionID) == nil
            }
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            guard case .inserted = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected inserted before binding rotation")
                await fixture.stop()
                return
            }

            _ = try await fixture.command("rotate-binding")
            try await Self.waitUntil(10) {
                !store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID)
            }
            let sentAfterRotation = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: fixture.bindingID
            )
            #expect(!sentAfterRotation)
            let afterRotation = try await fixture.stats()
            #expect(afterRotation["wireInputs"] as? Int == 0)
            #expect(afterRotation["inputs"] as? Int == 0)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func lostInsertionResultStaysUncertainAcrossRelaunchAndBlocksSendAndReplay() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)

            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .staged = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected staged")
                await fixture.stop()
                return
            }

            // Arm real 15-second lost insertion result on the actual source host.
            _ = try await fixture.command("drop-insertion-result")
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)

            let state = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID)
            guard case .uncertain(_, let expiry) = state.phase else {
                Issue.record("Expected uncertain after real 15s lost result, got \(state.phase)")
                await fixture.stop()
                return
            }
            #expect(expiry != nil)
            #expect(state.requiresClearConfirmation)
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))

            // Image-only Send must be refused on uncertain insertion (zero Send).
            let sentUncertain = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "", claudeSessionId: fixture.bindingID
            )
            #expect(!sentUncertain)
            let stats = try await fixture.stats()
            #expect(stats["insertions"] as? Int == 1)
            #expect(stats["droppedInsertionResults"] as? Int == 1)
            #expect(stats["inputs"] as? Int == 0)

            // Lifecycle suspension / simulated relaunch: close storage owner, clear UI state,
            // and prove attempting the same image again stays durably blocked with zero replay.
            store.retireImageAttachmentsForLifecycle()
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: true)
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .uncertain = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected durable uncertain fence across relaunch, got \(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase)")
                await fixture.stop()
                return
            }
            #expect(try await fixture.stats()["begins"] as? Int == 1)
            #expect(try await fixture.stats()["insertions"] as? Int == 1)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test(arguments: ["hub-native-disabled", "hub-codex"])
    func disabledHostFlagAndCodexSessionsBlockNativeImagesAndSendZeroFrames(_ mode: String) async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey, mode: mode)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let m = store.machines.first, m.status == .connected else { return false }
                return store.ownedSessionRoutes[store.sessionKey(machineID: m.id, sessionID: fixture.sessionID)] != nil
            }
            let machineID = try #require(store.machines.first?.id)

            let block = store.imageAttachmentBlock(machineID: machineID, sessionID: fixture.sessionID)
            #expect(block != nil)
            if mode == "hub-codex" {
                #expect(block == "Image attachments are available only for Claude sessions.")
            }

            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .refused(_, let canRetry) = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected refusal when \(mode)")
                await fixture.stop()
                return
            }
            #expect(!canRetry)
            let stats = try await fixture.stats()
            #expect(stats["begins"] as? Int == 0)
            #expect(stats["insertions"] as? Int == 0)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func expiredDraftRetiresAndBlocksSendAndRestartCleansUpOrphanedLocalCopy() async throws {
        let temp = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-direct-image-orphan-\(UUID())")
        let imgParent = temp.appendingPathComponent("parent")
        let imgRoot = imgParent.appendingPathComponent("images")
        try FileManager.default.createDirectory(at: imgRoot, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let backend = TestImageKeychainBackend()
        let service = "live.yooz.remi.tests.orphan.\(UUID().uuidString)"
        let account = UUID().uuidString
        defer {
            _ = backend.delete([
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ])
            try? FileManager.default.removeItem(at: temp)
        }

        // Simulate crash mid-copy: reserve + capture snapshot without finishing upload, then drop owner.
        let orphanedID: UUID = try {
            let handle = try IsolatedStoreEnv.openStorageHandle(
                parent: imgParent, root: imgRoot, backend: backend, service: service, account: account
            )
            let owner = try handle.activeOwner()
            let id = try owner.journal.reserveCopy()
            _ = try owner.snapshots.capture(id: id, data: Data([1, 2, 3, 4]))
            handle.closeOwner()
            return id
        }()
        let orphanPath = imgRoot.appendingPathComponent("image-\(orphanedID.uuidString.lowercased())")
        #expect(FileManager.default.fileExists(atPath: orphanPath.path))

        // On restart, opening storage reconciles and deletes the orphaned local snapshot automatically.
        let reopened = try IsolatedStoreEnv.openStorageHandle(
            parent: imgParent, root: imgRoot, backend: backend, service: service, account: account
        )
        let active = try reopened.activeOwner()
        #expect(active.journal.snapshot.localSnapshotID == nil)
        #expect(!FileManager.default.fileExists(atPath: orphanPath.path))
    }

    @MainActor
    @Test func naturalExpiryRetiresInsertedDraftAndBlocksEmptyAndTextSendWithZeroWireOrPTYInput() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)

            // Arm a real short expiry on host staged result, stage, and insert before expiry.
            _ = try await fixture.command("short-expiry")
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            guard case .inserted = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected inserted before short expiry, got \(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase)")
                await fixture.stop()
                return
            }

            // Wait for real expiry timer to transition to `.insertedExpired`.
            try await Self.waitUntil(25) {
                if case .insertedExpired = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase {
                    return true
                }
                return false
            }
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))

            // Both empty image-only AND nonempty text Send MUST be blocked while expired reference is unresolved.
            #expect(!(await store.sendChat(machineID: machineID, sessionId: fixture.sessionID, content: "")))
            #expect(!(await store.sendChat(machineID: machineID, sessionId: fixture.sessionID, content: "caption must not submit expired draft")))
            let stats = try await fixture.stats()
            #expect(stats["wireInputs"] as? Int == 0)
            #expect(stats["inputs"] as? Int == 0)
            #expect(stats["containsNewline"] as? Bool == false)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func queuedImageSendPermitRevokesOnLifecycleAndNotInvokedRestoresClaim() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)
            let key = store.sessionKey(machineID: machineID, sessionID: fixture.sessionID)
            let endpoint = try #require(store.ownedSessionRoutes[key])
            let conn = try #require(store.connections[endpoint])

            // Stage + insert.
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            guard case .inserted(let expiry) = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected inserted")
                await fixture.stop()
                return
            }

            // 1. Proven `.notInvoked` (transport fails before socket entry) restores unclaimed `.inserted`
            //    when original admission and expiry still hold (#1313 F12).
            await conn.ownedSetChatBeforeSend { throw FixtureError.deadline }
            let failedBeforeWrite = await store.sendChat(machineID: machineID, sessionId: fixture.sessionID, content: "")
            await conn.ownedSetChatBeforeSend(nil)
            #expect(!failedBeforeWrite)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .inserted(expiry: expiry))
            #expect(store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))
            let afterNotInvoked = try await fixture.stats()
            #expect(afterNotInvoked["wireInputs"] as? Int == 0)
            #expect(afterNotInvoked["inputs"] as? Int == 0)

            // 2. Queued Send paused right before socket entry: synchronous lifecycle retirement revokes
            //    the permit so ZERO bytes enter the socket, AND repeated text-plus-image Send is blocked (#1313 F6, F7, F8).
            actor Gate {
                var entered = false
                var released = false
                func hold() async throws {
                    entered = true
                    while !released { try await Task.sleep(for: .milliseconds(5)) }
                }
                func release() { released = true }
            }
            let gate = Gate()
            await conn.ownedSetChatBeforeSend { try await gate.hold() }
            // Pass claudeSessionId: nil to prove wire binding is derived from the claimed draft.
            let queuedSend = Task { @MainActor in
                await store.sendChat(machineID: machineID, sessionId: fixture.sessionID, content: "caption with image", claudeSessionId: nil)
            }
            try await Self.waitUntil(10) {
                store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .sendSubmitting(expiry: expiry)
            }
            while !(await gate.entered) { try await Task.sleep(for: .milliseconds(5)) }

            // Repeated text-plus-image Send while `.sendSubmitting` MUST be blocked.
            let repeatWhileSubmitting = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "second tap while submitting"
            )
            #expect(!repeatWhileSubmitting)

            // Retire for background/lock while the first Send is still paused before socket entry.
            store.retireImageAttachmentsForLifecycle()
            await gate.release()
            let queuedResult = await queuedSend.value
            await conn.ownedSetChatBeforeSend(nil)
            #expect(!queuedResult)
            let afterLifecycleRevoke = try await fixture.stats()
            #expect(afterLifecycleRevoke["wireInputs"] as? Int == 0)
            #expect(afterLifecycleRevoke["inputs"] as? Int == 0)
            #expect(!store.canSendImageOnlyDraft(machineID: machineID, sessionID: fixture.sessionID))

            // 3. Verify text-plus-image Send claims once when permitted (claudeSessionId: nil derives binding).
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: true)
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            let sentTextPlusImage = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "describe this image", claudeSessionId: nil
            )
            #expect(sentTextPlusImage)
            try await Self.waitUntil(5) {
                if case .sendRequested = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase {
                    return true
                }
                return false
            }
            // Both empty and caption retries after handoff MUST be blocked until confirmed Clear Status.
            let repeatEmpty = await store.sendChat(machineID: machineID, sessionId: fixture.sessionID, content: "")
            #expect(!repeatEmpty)
            let repeatCaption = await store.sendChat(
                machineID: machineID, sessionId: fixture.sessionID, content: "retry caption after handoff", claudeSessionId: nil
            )
            #expect(!repeatCaption)
            let sendDeadline = ContinuousClock.now.advanced(by: .seconds(5))
            var afterTextPlusImage = try await fixture.stats()
            while (afterTextPlusImage["inputs"] as? Int ?? 0) < 1 && ContinuousClock.now < sendDeadline {
                try await Task.sleep(for: .milliseconds(25))
                afterTextPlusImage = try await fixture.stats()
            }
            #expect(afterTextPlusImage["wireInputs"] as? Int == 1)
            #expect(afterTextPlusImage["inputs"] as? Int == 1)
            #expect(afterTextPlusImage["emptyInputs"] as? Int == 0)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func lifecycleAndDisconnectDropOwnerRetainCleanupRecordAndRelaunchRehydratesClear() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)

            // 1. Stage image, then trigger lifecycle retirement: `.staged` MUST become non-actionable
            //    and `ImageTransferOwner` MUST be dropped so `ImageInstallationOwner` releases its lease (#1313 F8).
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .staged = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected staged")
                await fixture.stop()
                return
            }
            store.retireImageAttachmentsForLifecycle()
            guard case .uncertain = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected staged draft to retire on lifecycle, got \(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase)")
                await fixture.stop()
                return
            }
            // Add to draft MUST be a no-op after lifecycle retirement (0 insertions).
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            #expect(try await fixture.stats()["insertions"] as? Int == 0)

            // Prove `ImageInstallationOwner` was actually released (reopening lease succeeds immediately).
            try {
                let reopenedLeaseHandle = try #require(store.imageStorageHandle)
                let reopenedOwner = try ImageInstallationOwner.open(lease: reopenedLeaseHandle.lease, keys: reopenedLeaseHandle.keys)
                #expect(reopenedOwner.journal.snapshot.records.count == 1)
                reopenedLeaseHandle.closeOwner()
            }()

            // Explicit Clear Status compacts the retired staged record so a new upload succeeds (#1313 F9).
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: false)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .idle)

            // 2. Stage again, then force ACTUAL child socket disconnect; Clear Status MUST compact the
            //    retained record ID so a fresh upload succeeds after reconnect (#1313 F9).
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .staged = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected second staged upload after Clear Status")
                await fixture.stop()
                return
            }
            _ = try await fixture.command("disconnect-child")
            try await Self.waitUntil(10) {
                if case .uncertain = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase {
                    return true
                }
                return false
            }
            await store.dismissImageAttachment(machineID: machineID, sessionID: fixture.sessionID, confirmedPossibleReference: false)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .idle)

            // Wait for reconnect, then stage a 3rd time to prove the ledger is NOT wedged by stagedActionOutstanding.
            try await Self.waitUntil(20) {
                store.imageAttachmentBlock(machineID: machineID, sessionID: fixture.sessionID) == nil
            }
            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .staged = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected third staged upload after disconnect + Clear, got \(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase)")
                await fixture.stop()
                return
            }
            // Leave this 3rd record `.staged` and simulate app relaunch with a brand-new MachineStore
            // pointing to the exact same storage directory + Keychain backend (#1313 F9 relaunch rehydration).
            store.retireImageAttachmentsForLifecycle()
            store.stop()
            store.imageStorageHandle = nil

            let imgParent = env.imageParent
            let imgRoot = imgParent.appendingPathComponent("images")
            let relaunchProfileDir = env.tempDir.appendingPathComponent("profiles-relaunch")
            try FileManager.default.createDirectory(at: relaunchProfileDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let ca = try OwnedRelayCA(path: fixture.certPath)
            let relaunchSession = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            // Never invalidated: after a failed step the store may still reconnect on it, and a new task in
            // an invalidated session ends the whole test process.
            let relaunchedStore = MachineStore(
                profiles: [],
                identity: identity,
                clientVersion: "test",
                clientId: "direct-image-relaunch-test"
            )
            relaunchedStore.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: relaunchProfileDir))
            relaunchedStore.useOwnedTestSession(relaunchSession)
            relaunchedStore.ownedSecureFixtureAdmissionControl = true
            let backend = env.keychainBackend
            let service = env.keychainService
            let account = env.keychainAccount
            relaunchedStore.imageStorageFactory = {
                try IsolatedStoreEnv.openStorageHandle(
                    parent: imgParent, root: imgRoot, backend: backend, service: service, account: account
                )
            }
            defer { relaunchedStore.stop() }
            relaunchedStore.start()
            relaunchedStore.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = relaunchedStore.machines.first?.id else { return false }
                return relaunchedStore.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
                    && relaunchedStore.imageAttachment(machineID: id, sessionID: fixture.sessionID).phase != ImageAttachmentState.Phase.idle
            }
            let relaunchedMachineID = try #require(relaunchedStore.machines.first?.id)
            guard case .uncertain = relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected rehydrated blocking status after relaunch")
                await fixture.stop()
                return
            }
            // Clear Status on the relaunched store MUST compact `.stagedOrphaned` and unblock new uploads!
            await relaunchedStore.dismissImageAttachment(
                machineID: relaunchedMachineID, sessionID: fixture.sessionID, confirmedPossibleReference: false
            )
            #expect(relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID).phase == ImageAttachmentState.Phase.idle)
            await relaunchedStore.stageImage(
                machineID: relaunchedMachineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png
            )
            guard case .staged = relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected upload to succeed after relaunch rehydration + Clear, got \(relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID).phase)")
                await fixture.stop()
                return
            }
            #expect(try await fixture.stats()["begins"] as? Int == 4)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func liveAdmissionTokenCancelsProviderLoadAndBlocksStagingAfterRebindOrLifecycle() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)

            // 1. Acquire live admission token, register async provider load, then trigger background retirement.
            guard case .admitted(let lifecycleToken) = store.beginImageSelection(machineID: machineID, sessionID: fixture.sessionID) else {
                Issue.record("Expected live admission token")
                await fixture.stop()
                return
            }
            let lifecycleLoadTask: Task<Void, Never> = Task {
                try? await Task.sleep(for: .seconds(30))
                return
            }
            store.registerImageProviderTask(lifecycleLoadTask, for: lifecycleToken)
            store.retireImageAttachmentsForLifecycle()
            #expect(lifecycleLoadTask.isCancelled)
            await store.stageImage(admissionToken: lifecycleToken, data: bytes, sourceContentType: .png)
            #expect(try await fixture.stats()["begins"] as? Int == 0)

            // 2. Acquire live admission token, register async provider load, then rotate session binding.
            guard case .admitted(let rebindToken) = store.beginImageSelection(machineID: machineID, sessionID: fixture.sessionID) else {
                Issue.record("Expected second live admission token")
                await fixture.stop()
                return
            }
            let rebindLoadTask: Task<Void, Never> = Task {
                try? await Task.sleep(for: .seconds(30))
                return
            }
            store.registerImageProviderTask(rebindLoadTask, for: rebindToken)
            _ = try await fixture.command("rotate-binding")
            try await Self.waitUntil(10) { rebindLoadTask.isCancelled }
            #expect(rebindLoadTask.isCancelled)
            // Staging with the pre-rebind token MUST send zero frames onto the replacement binding.
            await store.stageImage(admissionToken: rebindToken, data: bytes, sourceContentType: .png)
            #expect(try await fixture.stats()["begins"] as? Int == 0)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test(arguments: [true, false])
    func freshStoreRelaunchRestoresInsertedAndUncertainAndBlocksCaptionUntilConfirmedClear(_ confirmedOutcome: Bool) async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)

            await store.stageImage(machineID: machineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png)
            guard case .staged(let originalExpiry) = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase else {
                Issue.record("Expected staged before insertion")
                await fixture.stop()
                return
            }

            if !confirmedOutcome {
                _ = try await fixture.command("drop-insertion-result")
            }
            await store.addStagedImageToDraft(machineID: machineID, sessionID: fixture.sessionID)
            let preRelaunchState = store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID)
            if confirmedOutcome {
                #expect(preRelaunchState.phase == .inserted(expiry: originalExpiry))
            } else {
                guard case .uncertain(_, let expiry) = preRelaunchState.phase else {
                    Issue.record("Expected uncertain after dropped insertion result, got \(preRelaunchState.phase)")
                    await fixture.stop()
                    return
                }
                #expect(expiry == originalExpiry)
            }

            // Simulate full app relaunch with a brand-new MachineStore sharing the same storage + Keychain.
            store.retireImageAttachmentsForLifecycle()
            store.stop()
            store.imageStorageHandle = nil

            let imgParent = env.imageParent
            let imgRoot = imgParent.appendingPathComponent("images")
            let relaunchProfileDir = env.tempDir.appendingPathComponent("profiles-relaunch-insertion")
            try FileManager.default.createDirectory(at: relaunchProfileDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let ca = try OwnedRelayCA(path: fixture.certPath)
            let relaunchSession = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            // Never invalidated: after a failed step the store may still reconnect on it, and a new task in
            // an invalidated session ends the whole test process.
            let relaunchedStore = MachineStore(
                profiles: [],
                identity: identity,
                clientVersion: "test",
                clientId: "direct-image-relaunch-insertion-test"
            )
            relaunchedStore.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: relaunchProfileDir))
            relaunchedStore.useOwnedTestSession(relaunchSession)
            relaunchedStore.ownedSecureFixtureAdmissionControl = true
            let backend = env.keychainBackend
            let service = env.keychainService
            let account = env.keychainAccount
            relaunchedStore.imageStorageFactory = {
                try IsolatedStoreEnv.openStorageHandle(
                    parent: imgParent, root: imgRoot, backend: backend, service: service, account: account
                )
            }
            defer { relaunchedStore.stop() }
            relaunchedStore.start()
            relaunchedStore.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = relaunchedStore.machines.first?.id else { return false }
                return relaunchedStore.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let relaunchedMachineID = try #require(relaunchedStore.machines.first?.id)

            // Ordinary caption Send MUST be blocked with zero frames sent, restoring `.uncertain`
            // with the original expiry and `requiresClearConfirmation: true`.
            let blockedCaption = await relaunchedStore.sendChat(
                machineID: relaunchedMachineID,
                sessionId: fixture.sessionID,
                content: "caption must not bypass relaunched insertion",
                claudeSessionId: fixture.bindingID
            )
            #expect(!blockedCaption)
            let restoredState = relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID)
            guard case .uncertain(_, let restoredExpiry) = restoredState.phase else {
                Issue.record("Expected restored .uncertain after relaunch, got \(restoredState.phase)")
                await fixture.stop()
                return
            }
            #expect(restoredExpiry == originalExpiry)
            #expect(restoredState.requiresClearConfirmation)
            let afterBlockedCaption = try await fixture.stats()
            #expect(afterBlockedCaption["wireInputs"] as? Int == 0)
            #expect(afterBlockedCaption["inputs"] as? Int == 0)

            // Unconfirmed Clear Status is refused; confirmed Clear Status unblocks Send for this app run.
            await relaunchedStore.dismissImageAttachment(
                machineID: relaunchedMachineID, sessionID: fixture.sessionID, confirmedPossibleReference: false
            )
            #expect(relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID).phase != .idle)
            await relaunchedStore.dismissImageAttachment(
                machineID: relaunchedMachineID, sessionID: fixture.sessionID, confirmedPossibleReference: true
            )
            #expect(relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID).phase == .idle)

            // Verify durable journal state after confirmed Clear Status.
            let journalRecords: [ImageRecoveryLedger.Record] = try {
                let handle = try #require(relaunchedStore.imageStorageHandle)
                let owner = try handle.activeOwner()
                let records = owner.journal.snapshot.records
                handle.closeOwner()
                return records
            }()
            if confirmedOutcome {
                #expect(journalRecords.isEmpty)
            } else {
                #expect(journalRecords.contains { $0.exposure == .insertionUncertain(expiry: originalExpiry) })
            }

            // Ordinary caption Send succeeds in this app run after confirmed Clear Status.
            let sentAfterClear = await relaunchedStore.sendChat(
                machineID: relaunchedMachineID,
                sessionId: fixture.sessionID,
                content: "caption after confirmed clear",
                claudeSessionId: fixture.bindingID
            )
            #expect(sentAfterClear)
            let sendDeadline = ContinuousClock.now.advanced(by: .seconds(5))
            var afterClearSend = try await fixture.stats()
            while (afterClearSend["inputs"] as? Int ?? 0) < 1 && ContinuousClock.now < sendDeadline {
                try await Task.sleep(for: .milliseconds(25))
                afterClearSend = try await fixture.stats()
            }
            #expect(afterClearSend["wireInputs"] as? Int == 1)
            #expect(afterClearSend["inputs"] as? Int == 1)

            // For uncertain insertions, durable replay fence remains active even after confirmed Clear.
            if !confirmedOutcome {
                await relaunchedStore.stageImage(
                    machineID: relaunchedMachineID, sessionID: fixture.sessionID, data: bytes, sourceContentType: .png
                )
                guard case .uncertain = relaunchedStore.imageAttachment(machineID: relaunchedMachineID, sessionID: fixture.sessionID).phase else {
                    Issue.record("Expected durable uncertain fence to stay enforced after confirmed Clear")
                    await fixture.stop()
                    return
                }
                #expect(try await fixture.stats()["begins"] as? Int == 1)
            }

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func stagingRetirementDuringCleanupPreventsUploadFromBeginning() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixture = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPath: fixture.certPath)
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixture.rootPort, expectedPublicKey: fixture.publicKey))
            try await Self.waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.imageAttachmentBlock(machineID: id, sessionID: fixture.sessionID) == nil
            }
            let machineID = try #require(store.machines.first?.id)
            let key = store.sessionKey(machineID: machineID, sessionID: fixture.sessionID)

            guard case .admitted(let token) = store.beginImageSelection(machineID: machineID, sessionID: fixture.sessionID) else {
                Issue.record("Expected live admission token")
                await fixture.stop()
                return
            }

            actor CleanupGate {
                var released = false
                func hold() async {
                    while !released { try? await Task.sleep(for: .milliseconds(5)) }
                }
                func release() { released = true }
            }
            let gate = CleanupGate()
            // Pause `cleanupSettledRuntime` at its retired slot task await.
            store.retiredImageSlotTasks[key] = Task {
                await gate.hold()
            }

            let stageTask = Task { @MainActor in
                await store.stageImage(admissionToken: token, data: bytes, sourceContentType: .png)
            }
            // Wait until `cleanupSettledRuntime` removed the slot task and suspended on it.
            try await Self.waitUntil(10) {
                store.retiredImageSlotTasks[key] == nil
            }
            #expect(store.activeImageAdmissions[token.id] != nil)
            #expect(store.imageAttachmentRuntimes[key] == nil)

            // Trigger background/lock retirement while cleanup is suspended, then release cleanup.
            store.retireImageAttachmentsForLifecycle()
            #expect(store.activeImageAdmissions[token.id] == nil)
            await gate.release()
            await stageTask.value

            #expect(try await fixture.stats()["begins"] as? Int == 0)
            #expect(store.imageAttachmentRuntimes[key] == nil)
            #expect(store.imageAttachment(machineID: machineID, sessionID: fixture.sessionID).phase == .idle)

            await fixture.stop()
        } catch {
            await fixture.stop()
            throw error
        }
    }

    @MainActor
    @Test func clearInSessionBLeavesSessionAStagedRecordIntactAndAddToDraftWorks() async throws {
        let bytes = try Self.repoImageData("fixture.png")
        let identity = ClientIdentity()
        let fixtureA = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let fixtureB = try await IsolatedImageFixture(clientPublicKey: identity.publicIdentity.publicKey)
        let env = try IsolatedStoreEnv(identity: identity, certPaths: [fixtureA.certPath, fixtureB.certPath])
        defer { env.cleanup() }
        do {
            let store = env.store
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixtureA.rootPort, expectedPublicKey: fixtureA.publicKey))
            store.addMachine(.secureDirect(host: "127.0.0.1", port: fixtureB.rootPort, expectedPublicKey: fixtureB.publicKey))
            try await Self.waitUntil(20) {
                guard let mA = store.machines.first(where: { $0.endpoint.port == fixtureA.rootPort }),
                      let mB = store.machines.first(where: { $0.endpoint.port == fixtureB.rootPort })
                else { return false }
                return store.imageAttachmentBlock(machineID: mA.id, sessionID: fixtureA.sessionID) == nil
                    && store.imageAttachmentBlock(machineID: mB.id, sessionID: fixtureB.sessionID) == nil
            }
            let machineA = try #require(store.machines.first(where: { $0.endpoint.port == fixtureA.rootPort })?.id)
            let machineB = try #require(store.machines.first(where: { $0.endpoint.port == fixtureB.rootPort })?.id)
            let keyA = store.sessionKey(machineID: machineA, sessionID: fixtureA.sessionID)
            let keyB = store.sessionKey(machineID: machineB, sessionID: fixtureB.sessionID)

            // 1. Stage an image in Session A.
            await store.stageImage(machineID: machineA, sessionID: fixtureA.sessionID, data: bytes, sourceContentType: .png)
            guard case .staged(let expiryA) = store.imageAttachment(machineID: machineA, sessionID: fixtureA.sessionID).phase else {
                Issue.record("Expected Session A to be staged")
                await fixtureA.stop()
                await fixtureB.stop()
                return
            }
            let recordA = try #require(store.imageAttachmentRuntimes[keyA]?.recordID)

            // 2. Recovery rehydration in Session B must ignore Session A's live `.staged` record.
            store.rehydrateImageRecoveryIfNeeded(machineID: machineB, sessionID: fixtureB.sessionID)
            #expect(store.imageAttachment(machineID: machineB, sessionID: fixtureB.sessionID).phase == .idle)
            #expect(!store.rehydratedBlockingImageRecordIDs.contains(recordA))
            #expect(!(store.retiredImageCleanupRecordIDs[keyB]?.contains(recordA) ?? false))

            // 3. Staging in Session B hits `stagedActionOutstanding`; clearing Session B must leave
            //    Session A's live journal record and storage owner intact.
            await store.stageImage(machineID: machineB, sessionID: fixtureB.sessionID, data: bytes, sourceContentType: .png)
            #expect(store.imageAttachment(machineID: machineB, sessionID: fixtureB.sessionID).phase != .idle)
            await store.dismissImageAttachment(machineID: machineB, sessionID: fixtureB.sessionID, confirmedPossibleReference: false)
            #expect(store.imageAttachment(machineID: machineB, sessionID: fixtureB.sessionID).phase == .idle)
            #expect(!store.rehydratedBlockingImageRecordIDs.contains(recordA))
            #expect(!(store.retiredImageCleanupRecordIDs[keyB]?.contains(recordA) ?? false))

            let ownerAfterBClear = try #require(try store.imageStorageHandle?.activeOwner())
            #expect(ownerAfterBClear.journal.snapshot.records.contains {
                $0.id == recordA && $0.exposure == .staged(expiry: expiryA)
            })
            #expect(store.imageAttachment(machineID: machineA, sessionID: fixtureA.sessionID).phase == .staged(expiry: expiryA))

            // 4. Add to Draft still succeeds in Session A.
            await store.addStagedImageToDraft(machineID: machineA, sessionID: fixtureA.sessionID)
            #expect(store.imageAttachment(machineID: machineA, sessionID: fixtureA.sessionID).phase == .inserted(expiry: expiryA))
            let statsA = try await fixtureA.stats()
            #expect(statsA["insertions"] as? Int == 1)
            #expect(statsA["referenceOnly"] as? Bool == true)
            #expect(statsA["containsNewline"] as? Bool == false)

            await fixtureA.stop()
            await fixtureB.stop()
        } catch {
            await fixtureA.stop()
            await fixtureB.stop()
            throw error
        }
    }

    // MARK: - OG-TRUST: System-Trusted WSS Direct Claude Image Control

    @Test func ogTrustImageInputsNeedTheExactOptIn() {
        let environment = ProcessInfo.processInfo.environment
        let inputs = environment.keys.filter { $0.hasPrefix("PANE_WSS_") || $0 == "PANE_FIXTURE_SESSION_ID" }
        if !inputs.isEmpty {
            #expect(
                environment["PANE_SYSTEM_TRUST"] == "1",
                "OG-TRUST inputs are set but PANE_SYSTEM_TRUST is not exactly 1, so the positive system-trust image test would not run"
            )
        }
    }

    @MainActor
    @Test(.enabled(
        if: ProcessInfo.processInfo.environment["PANE_SYSTEM_TRUST"] == "1",
        "OG-TRUST pending: PANE_SYSTEM_TRUST is unset, so the system-trusted direct image test did not run"
    ))
    func systemTrustedDirectClaudeImageStagesAddsAndSendsOnce() async throws {
        let environment = ProcessInfo.processInfo.environment
        let rootURL = try #require(environment["PANE_WSS_ROOT_A"].flatMap(URLComponents.init(string:)))
        let sessionID = try #require(environment["PANE_FIXTURE_SESSION_ID"])
        let seedFile = try #require(environment["PANE_WSS_CLIENT_KEY_FILE"])
        try #require(rootURL.scheme == "wss" && rootURL.path == "/ws")
        let host = try #require(rootURL.host)
        let port = try #require(rootURL.port)
        let seedMode = try #require(FileManager.default.attributesOfItem(atPath: seedFile)[.posixPermissions] as? Int)
        try #require(seedMode & 0o077 == 0, "The device seed must be private")
        let client = try ClientIdentity(rawPrivateKey: Data(contentsOf: URL(fileURLWithPath: seedFile)))
        let pngBytes = try Self.repoImageData("fixture.png")

        // Production URLSession.shared: normal OS trust only, zero owned CA.
        let env = try IsolatedStoreEnv(identity: client, certPath: nil, useOwnedFixtureControl: false)
        defer { env.cleanup() }
        let store = env.store
        store.start()
        store.addMachine(.secureDirect(host: host, port: port), displayName: "OG Image Host")
        try await Self.waitUntil(20) {
            guard let id = store.machines.first?.id else { return false }
            return store.imageAttachmentBlock(machineID: id, sessionID: sessionID) == nil
        }
        let machineID = try #require(store.machines.first?.id)
        await store.stageImage(machineID: machineID, sessionID: sessionID, data: pngBytes, sourceContentType: .png)
        guard case .staged = store.imageAttachment(machineID: machineID, sessionID: sessionID).phase else {
            Issue.record("Expected staged over system-trusted WSS")
            return
        }
        await store.addStagedImageToDraft(machineID: machineID, sessionID: sessionID)
        guard case .inserted = store.imageAttachment(machineID: machineID, sessionID: sessionID).phase else {
            Issue.record("Expected inserted over system-trusted WSS")
            return
        }
        let sent = await store.sendChat(machineID: machineID, sessionId: sessionID, content: "")
        #expect(sent)
        let repeatSend = await store.sendChat(machineID: machineID, sessionId: sessionID, content: "")
        #expect(!repeatSend)
    }
    #endif
}
