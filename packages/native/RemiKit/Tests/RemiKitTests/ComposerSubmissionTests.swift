import Foundation
import Testing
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

    @Test func macComposerAndInteractionBarWireExplicitImagePastePolicy() throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let uiSources = packageRoot.appendingPathComponent("Sources/RemiUI", isDirectory: true)
        let composer = try String(contentsOf: uiSources.appendingPathComponent("Composer.swift"), encoding: .utf8)
        let bar = try String(contentsOf: uiSources.appendingPathComponent("SessionInteractionBar.swift"), encoding: .utf8)

        #expect(composer.contains("RemiImagePastePolicy.shouldHandleComposerPaste"))
        #expect(bar.contains("onPasteImage: composerPasteImageAction(promptWaiting: promptWaiting)"))
    }
}
