import Foundation
import SwiftUI
import Testing
#if os(macOS)
import AppKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
#endif
@testable import RemiUI

@Suite struct ComposerSubmissionTests {
    @Test func trimsPayloadBeforeSending() {
        #expect(RemiComposerSubmission.content(from: "  Review this change\n") == "Review this change")
    }

    @Test(arguments: ["", " ", "\n\t"])
    func rejectsEmptyPayloads(_ draft: String) {
        #expect(RemiComposerSubmission.content(from: draft) == nil)
    }

    @Test func preservesInteriorWhitespace() {
        #expect(RemiComposerSubmission.content(from: "run  both steps") == "run  both steps")
    }

    @Test func unavailableImageEntryExplainsAndCanBeOpenedAgain() {
        var notice = RemiImageAttachmentNotice()
        #expect(!notice.isPresented)
        notice.explain()
        #expect(notice.isPresented)
        #expect(RemiImageAttachmentNotice.message == "Image attachments are not available in this version of the app.")
        notice.dismiss()
        #expect(!notice.isPresented)
        notice.explain()
        #expect(notice.isPresented)
    }

    @Test func imageAttachmentOfferRequiresALiveMainSession() {
        #expect(RemiImageAttachmentNotice.isOffered(for: .liveMain(promptWaiting: false)))
        #expect(!RemiImageAttachmentNotice.isOffered(for: .liveSubagent))
        #expect(!RemiImageAttachmentNotice.isOffered(for: .finished))
        #expect(RemiImageAttachmentNotice.isOffered(isLiveMain: true))
        #expect(!RemiImageAttachmentNotice.isOffered(isLiveMain: false))
    }

    @Test func imageNoticeAndOfferPolicyAreUsedByBothCallSites() throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let uiSources = packageRoot.appendingPathComponent("Sources/RemiUI", isDirectory: true)
        let bar = try String(contentsOf: uiSources.appendingPathComponent("SessionInteractionBar.swift"), encoding: .utf8)
        let board = try String(contentsOf: uiSources.appendingPathComponent("BoardTile.swift"), encoding: .utf8)

        #expect(bar.contains("RemiImageAttachmentNotice.isOffered(for: state)"))
        #expect(board.contains("RemiImageAttachmentNotice.isOffered(isLiveMain: session.isLive)"))
        #expect(bar.contains("RemiImageAttachmentNotice.message"))
        #expect(bar.contains("Text(RemiImageAttachmentNotice.message)"))
        #expect(board.contains("availability: extras.imageAvailability"))
        #expect(board.contains("onOpenSession: onOpen"))
        #expect(!board.contains("ImageTransferOwner"))
    }

    @Test func confirmedImageDraftPermitsEmptySubmissionWhilePreservingTextOnlyValidation() {
        #expect(RemiComposerSubmission.submissionContent(from: "", hasConfirmedImageDraft: false) == nil)
        #expect(RemiComposerSubmission.submissionContent(from: " \n\t ", hasConfirmedImageDraft: false) == nil)
        #expect(RemiComposerSubmission.submissionContent(from: "", hasConfirmedImageDraft: true) == "")
        #expect(RemiComposerSubmission.submissionContent(from: "  \n ", hasConfirmedImageDraft: true) == "")
        #expect(RemiComposerSubmission.submissionContent(from: "  describe this  ", hasConfirmedImageDraft: true) == "describe this")
    }

    @Test func composerActionResolvesSendImageDraftOnlyWhenNoPromptIsWaiting() {
        let imageOnly = RemiComposerAction.resolve(
            draft: "",
            keyboardUp: false,
            atLatest: true,
            promptWaiting: false,
            isSending: false,
            hasConfirmedImageDraft: true
        )
        #expect(imageOnly.role == .send)
        #expect(imageOnly.label == "Send image draft")
        #expect(imageOnly.isEnabled)

        let blockedByPrompt = RemiComposerAction.resolve(
            draft: "",
            keyboardUp: false,
            atLatest: true,
            promptWaiting: true,
            isSending: false,
            hasConfirmedImageDraft: true
        )
        #expect(blockedByPrompt.role == .interrupt)

        let sending = RemiComposerAction.resolve(
            draft: "",
            keyboardUp: false,
            atLatest: true,
            promptWaiting: false,
            isSending: true,
            hasConfirmedImageDraft: true
        )
        #expect(sending.role == .send)
        #expect(!sending.isEnabled)

        let noImage = RemiComposerAction.resolve(
            draft: "",
            keyboardUp: false,
            atLatest: true,
            promptWaiting: false,
            isSending: false,
            hasConfirmedImageDraft: false
        )
        #expect(noImage.role == .jumpToLatest)
        #expect(!noImage.isEnabled)
    }

    @Test func boardTileImageAvailabilityDefaultsNilAndSupportsOpenSessionOrUnavailable() {
        #expect(RemiBoardTileExtras().imageAvailability == nil)
        #expect(RemiBoardTileExtras(imageAvailability: .openSession).imageAvailability == .openSession)
        #expect(
            RemiBoardTileExtras(imageAvailability: .unavailable("Use a secure connection.")).imageAvailability
                == .unavailable("Use a secure connection.")
        )
    }

    @Test func macComposerPastePolicyRoutesOnlyExplicitImageWithoutPlainText() {
        #expect(RemiImagePastePolicy.shouldHandleComposerPaste(
            hasPlainText: false,
            hasImageData: true,
            canPasteImage: true
        ))
        // Normal text paste (or Finder copies carrying both text and icon data) stays text paste.
        #expect(!RemiImagePastePolicy.shouldHandleComposerPaste(
            hasPlainText: true,
            hasImageData: true,
            canPasteImage: true
        ))
        #expect(!RemiImagePastePolicy.shouldHandleComposerPaste(
            hasPlainText: false,
            hasImageData: false,
            canPasteImage: true
        ))
        #expect(!RemiImagePastePolicy.shouldHandleComposerPaste(
            hasPlainText: false,
            hasImageData: true,
            canPasteImage: false
        ))
    }

    #if os(macOS)
    private final class SpyPasteboardDataProvider: NSObject, NSPasteboardItemDataProvider {
        var providedTypes: [NSPasteboard.PasteboardType] = []
        let payloads: [NSPasteboard.PasteboardType: Data]
        let onProvide: ((NSPasteboard?, NSPasteboard.PasteboardType) -> Void)?

        init(
            payloads: [NSPasteboard.PasteboardType: Data],
            onProvide: ((NSPasteboard?, NSPasteboard.PasteboardType) -> Void)? = nil
        ) {
            self.payloads = payloads
            self.onProvide = onProvide
        }

        func pasteboard(
            _ pasteboard: NSPasteboard?,
            item: NSPasteboardItem,
            provideDataForType type: NSPasteboard.PasteboardType
        ) {
            providedTypes.append(type)
            if let data = payloads[type] {
                item.setData(data, forType: type)
            }
            onProvide?(pasteboard, type)
        }
    }

    private static func makeMinimalPNGData() throws -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let context = try #require(CGContext(
            data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
            space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        context.setFillColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1.0)
        context.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
        let image = try #require(context.makeImage())
        let buffer = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(
            buffer as CFMutableData, UTType.png.identifier as CFString, 1, nil
        ))
        CGImageDestinationAddImage(destination, image, nil)
        #expect(CGImageDestinationFinalize(destination))
        return buffer as Data
    }

    @MainActor
    @Test func macComposerPasteHandlerExercisesRealPasteboardWithoutUnadmittedReads() throws {
        let pngData = try Self.makeMinimalPNGData()
        let pasteboard = NSPasteboard(name: .init("live.yooz.remi.test.composer-paste.\(UUID().uuidString)"))
        defer { pasteboard.releaseGlobally() }

        // (a) Ordinary plain text passes through untouched and performs zero image-byte reads.
        do {
            pasteboard.clearContents()
            let item = NSPasteboardItem()
            let spy = SpyPasteboardDataProvider(payloads: [.png: pngData])
            item.setString("plain text snippet", forType: .string)
            item.setDataProvider(spy, forTypes: [.png])
            #expect(pasteboard.writeObjects([item]))

            var imageActionCount = 0
            let result = RemiImagePastePolicy.handleMacComposerPaste(
                modifiers: .command,
                canPasteImage: true,
                pasteboard: pasteboard
            ) {
                imageActionCount += 1
            }
            #expect(result == .ignored)
            #expect(imageActionCount == 0)
            #expect(spy.providedTypes.isEmpty)
        }

        // (b) Refused/ineligible image paste performs zero image-byte reads.
        do {
            pasteboard.clearContents()
            let item = NSPasteboardItem()
            let spy = SpyPasteboardDataProvider(payloads: [.png: pngData])
            item.setDataProvider(spy, forTypes: [.png])
            #expect(pasteboard.writeObjects([item]))

            var imageActionCount = 0
            let ineligible = RemiImagePastePolicy.handleMacComposerPaste(
                modifiers: .command,
                canPasteImage: false,
                pasteboard: pasteboard
            ) {
                imageActionCount += 1
            }
            let wrongModifiers = RemiImagePastePolicy.handleMacComposerPaste(
                modifiers: [.command, .shift],
                canPasteImage: true,
                pasteboard: pasteboard
            ) {
                imageActionCount += 1
            }
            #expect(ineligible == .ignored)
            #expect(wrongModifiers == .ignored)
            #expect(imageActionCount == 0)
            #expect(spy.providedTypes.isEmpty)
        }

        // (b2) TIFF-only pasteboard is not routed as supported image paste and performs zero reads.
        do {
            pasteboard.clearContents()
            let item = NSPasteboardItem()
            let spy = SpyPasteboardDataProvider(payloads: [.tiff: Data([0x49, 0x49, 0x2A, 0x00])])
            item.setDataProvider(spy, forTypes: [.tiff])
            #expect(pasteboard.writeObjects([item]))

            var imageActionCount = 0
            let tiffResult = RemiImagePastePolicy.handleMacComposerPaste(
                modifiers: .command,
                canPasteImage: true,
                pasteboard: pasteboard
            ) {
                imageActionCount += 1
            }
            #expect(tiffResult == .ignored)
            #expect(imageActionCount == 0)
            #expect(spy.providedTypes.isEmpty)

            // Explicit Paste Image inspection also detects TIFF cleanly without reading bytes.
            #expect(RemiImagePastePolicy.inspectMacPasteboard(pasteboard) == .tiffUnsupported)
            #expect(spy.providedTypes.isEmpty)
        }

        // (c) Admitted image paste invokes the image action exactly once and materializes bytes once.
        do {
            pasteboard.clearContents()
            let item = NSPasteboardItem()
            let spy = SpyPasteboardDataProvider(payloads: [.png: pngData])
            item.setDataProvider(spy, forTypes: [.png])
            #expect(pasteboard.writeObjects([item]))

            var imageActionCount = 0
            var inspectedAtCallback: RemiImagePastePolicy.MacPasteboardInspection?
            let admitted = RemiImagePastePolicy.handleMacComposerPaste(
                modifiers: .command,
                canPasteImage: true,
                pasteboard: pasteboard
            ) {
                imageActionCount += 1
                inspectedAtCallback = RemiImagePastePolicy.inspectMacPasteboard(pasteboard)
            }
            #expect(admitted == .handled)
            #expect(imageActionCount == 1)
            // Zero reads occurred during Command-V routing or advertised-type inspection.
            #expect(spy.providedTypes.isEmpty)

            // Reading the inspected image materializes bytes exactly once.
            guard case .supported(let pbTypeRaw, let utType, let pbNameRaw, let changeCount) = inspectedAtCallback else {
                Issue.record("Expected supported PNG pasteboard inspection")
                return
            }
            #expect(utType == .png)
            let loaded = try RemiImagePastePolicy.readInspectedMacPasteboardImage(
                pasteboardNameRawValue: pbNameRaw,
                pasteboardTypeRawValue: pbTypeRaw,
                expectedChangeCount: changeCount
            )
            #expect(loaded.contentType == .png)
            #expect(loaded.data == pngData)
            #expect(spy.providedTypes == [.png])
        }
    }

    @MainActor
    @Test func macPasteboardReadDiscardsBytesWhenClipboardChangeCountMutatesDuringDataRead() throws {
        let originalPNG = try Self.makeMinimalPNGData()
        let pasteboardName = NSPasteboard.Name("live.yooz.remi.test.stale-paste.\(UUID().uuidString)")
        let pasteboard = NSPasteboard(name: pasteboardName)
        defer { pasteboard.releaseGlobally() }

        pasteboard.clearContents()
        let item = NSPasteboardItem()
        let spy = SpyPasteboardDataProvider(payloads: [.png: originalPNG]) { _, _ in
            // Mutate the same named pasteboard while `data(forType:)` is materializing bytes,
            // simulating another app replacing the clipboard mid-read.
            let target = NSPasteboard(name: pasteboardName)
            target.clearContents()
            target.setString("replacement clipboard payload", forType: .string)
        }
        item.setDataProvider(spy, forTypes: [.png])
        #expect(pasteboard.writeObjects([item]))

        let inspection = RemiImagePastePolicy.inspectMacPasteboard(pasteboard)
        guard case .supported(let pbTypeRaw, _, let pbNameRaw, let initialChangeCount) = inspection else {
            Issue.record("Expected supported PNG pasteboard inspection")
            return
        }
        #expect(spy.providedTypes.isEmpty)

        #expect(throws: RemiBoundedImageFileReader.Failure.staleClipboard) {
            _ = try RemiImagePastePolicy.readInspectedMacPasteboardImage(
                pasteboardNameRawValue: pbNameRaw,
                pasteboardTypeRawValue: pbTypeRaw,
                expectedChangeCount: initialChangeCount
            )
        }
        #expect(spy.providedTypes == [.png])
        #expect(pasteboard.changeCount > initialChangeCount)
    }
    #endif

    @MainActor
    @Test func sendControllerGuardsInFlightDoubleSendAndClearsOnlyExactSubmittedRevision() async {
        let controller = RemiSessionSendController()
        var draft = "first message"
        controller.observeDraft(draft)

        var sentPayloads: [String] = []
        var resumeFirstSend: CheckedContinuation<Bool, Never>?

        let started = controller.submit(
            state: .liveMain(promptWaiting: false),
            currentDraft: { draft },
            clearDraft: { draft = "" },
            hasConfirmedImageDraft: false
        ) { content in
            sentPayloads.append(content)
            return await withCheckedContinuation { continuation in
                resumeFirstSend = continuation
            }
        }
        #expect(started)
        #expect(controller.isSending)

        // Even if the interaction bar remounts after Chat -> Terminal -> Chat, the hoisted
        // controller refuses a second concurrent send while the first is in flight.
        let duplicate = controller.submit(
            state: .liveMain(promptWaiting: false),
            currentDraft: { draft },
            clearDraft: { draft = "" },
            hasConfirmedImageDraft: false
        ) { content in
            sentPayloads.append(content)
            return true
        }
        #expect(!duplicate)

        // Wait one yield so the task installs resumeFirstSend.
        await Task.yield()
        #expect(sentPayloads == ["first message"])

        // User edits the draft while the first send is in flight: completion must NOT wipe newer edits.
        draft = "newer follow-up"
        controller.observeDraft(draft)
        resumeFirstSend?.resume(returning: true)
        await controller.waitForInFlightSubmission()

        #expect(!controller.isSending)
        #expect(!controller.sendFailed)
        #expect(draft == "newer follow-up")

        // When draft stays on the exact submitted revision, completion clears it cleanly.
        let secondStarted = controller.submit(
            state: .liveMain(promptWaiting: false),
            currentDraft: { draft },
            clearDraft: { draft = "" },
            hasConfirmedImageDraft: false
        ) { content in
            sentPayloads.append(content)
            return true
        }
        #expect(secondStarted)
        await controller.waitForInFlightSubmission()

        #expect(!controller.isSending)
        #expect(draft.isEmpty)
        #expect(sentPayloads == ["first message", "newer follow-up"])

        // Failed send preserves draft and surfaces failure state.
        draft = "retry me"
        controller.observeDraft(draft)
        _ = controller.submit(
            state: .liveMain(promptWaiting: false),
            currentDraft: { draft },
            clearDraft: { draft = "" },
            hasConfirmedImageDraft: false
        ) { _ in false }
        await controller.waitForInFlightSubmission()

        #expect(controller.sendFailed)
        #expect(controller.sendFailureCount == 1)
        #expect(draft == "retry me")
    }

    @Test func macComposerAndInteractionBarWireProductionPasteAndSendController() throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let uiSources = packageRoot.appendingPathComponent("Sources/RemiUI", isDirectory: true)
        let composer = try String(contentsOf: uiSources.appendingPathComponent("Composer.swift"), encoding: .utf8)
        let bar = try String(contentsOf: uiSources.appendingPathComponent("SessionInteractionBar.swift"), encoding: .utf8)

        #expect(composer.contains("RemiImagePastePolicy.handleMacComposerPaste"))
        #expect(!composer.contains("pasteboard.data(forType:"))
        #expect(bar.contains("onPasteImage: composerPasteImageAction(promptWaiting: promptWaiting)"))
        #expect(bar.contains("RemiSessionSendController"))
    }
}
