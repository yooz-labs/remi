#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

@MainActor
struct ChatMediaViewTests {
    private let size = CGSize(width: 420, height: 540)

    @Test(arguments: [0, 100, 131, 132])
    func narrowStripsKeepTheFirstPreview(room: Int) {
        #expect(RemiChatMediaStrip.fit([68, 68, 68], room: CGFloat(room)) == 1)
        #expect(RemiChatMediaStrip.fit([68, 68, 68], room: 220) == 3)
    }

    @Test func pinchDriftDoesNotNavigateAndLiveZoomClampsPan() {
        let down = CGSize(width: 4, height: 90)
        let left = CGSize(width: -100, height: 5)
        #expect(RemiChatMediaViewerMotion.dragAction(down, scale: 1, pinching: true) == .none)
        #expect(RemiChatMediaViewerMotion.dragAction(left, scale: 1, pinching: true) == .none)
        #expect(RemiChatMediaViewerMotion.dragAction(down, scale: 1, pinching: false) == .close)
        #expect(RemiChatMediaViewerMotion.dragAction(left, scale: 1, pinching: false) == .move(1))
        let offset = CGSize(width: -80, height: 55)
        let size = CGSize(width: 200, height: 100)
        let viewport = RemiChatMediaViewerMotion.viewport(scale: 1, magnification: 1.5, size: size, offset: offset)
        #expect(viewport.zoom == 1.5)
        #expect(viewport.offset == CGSize(width: -50, height: 25))
    }

    @Test func timestampsAreReadOnlyForMissingSettledAnchors() throws {
        let fixture = ChatMediaViewFixture()
        let rows = [ChatMediaPlacementRow(entryUUIDs: ["tool-1", "tool-2"])]
        let fraction = try #require(RemiTranscriptMediaTimes.parse("2026-12-25T00:00:00.500Z"))
        let plain = try #require(RemiTranscriptMediaTimes.parse("2026-12-25T00:00:00Z"))
        #expect(fraction.timeIntervalSince(plain) == 0.5)
        #expect(RemiTranscriptMediaTimes.parse("invalid") == nil)
        var reads = 0
        func times(after: String?, settled: Bool, cleared: Bool = false) -> [Data: Date] {
            let item = fixture.image(0, entry: after)
            let state = ChatMediaItemState(ref: item.ref, item: item, phase: .idle, width: 400, height: 300,
                                           mediaType: .png, anchorSettled: settled)
            return RemiTranscriptMediaTimes.load(rows: rows, snapshot: .init(
                sessionId: fixture.key.sessionID, items: [state], hasMore: false, requireVisibleEntry: cleared)) {
                    reads += 1
                    return [Data("tool-2".utf8): plain]
                }
        }
        #expect(times(after: nil, settled: true).isEmpty)
        #expect(times(after: "tool-2", settled: true).isEmpty)
        #expect(times(after: "missing", settled: false).isEmpty)
        #expect(times(after: "missing", settled: true, cleared: true).isEmpty)
        #expect(reads == 0)
        #expect(times(after: "missing", settled: true)[Data("tool-2".utf8)] == plain)
        #expect(reads == 1)
    }

    @Test(arguments: [1, 3, 9])
    func foldedStepsRenderOneThreeAndNine(count: Int) async throws {
        let fixture = ChatMediaViewFixture()
        fixture.announce(fixture.items(count))
        let view = RenderedView(fixture.chat(), size: size)
        defer { view.close() }
        try await view.settle()
        #expect(view.shows("3 tool calls"))
        let firstLabel = count == 1 ? "Image from the agent" : "Image from the agent, 1 of \(count)"
        let tile = try #require(view.element(firstLabel))
        #expect(tile.frame.height == (count == 1 ? 112 : 68))
        #expect(tile.frame.width <= 200)
        if count == 9 {
            try await view.press("Show 6 more images")
            #expect(view.shows("4 of 9"))
            try await view.press("Next image")
            #expect(view.shows("5 of 9"))
            try await view.press("Close")
            #expect(view.element("Show 6 more images") != nil)
        } else {
            #expect(view.element(count == 1 ? firstLabel : "Image from the agent, 3 of 3") != nil)
            #expect(!view.shows("more images"))
        }
    }

    @Test(arguments: ChatMediaRefusalCode.allCases)
    func refusalCopyAndRetry(code: ChatMediaRefusalCode) async throws {
        let fixture = ChatMediaViewFixture()
        fixture.announce(fixture.items(1))
        let ref = try #require(fixture.snapshot?.items.first?.ref)
        fixture.fetchRefusal = code
        fixture.store.loadChatMediaNow(machineID: fixture.key.machineID, sessionID: fixture.key.sessionID, ref: ref)
        try await fixture.until(seconds: code == .busy ? 30 : 4) { fixture.snapshot?.items.first?.phase.historyIsRefused == true }
        let view = RenderedView(fixture.chat(), size: size)
        defer { view.close() }
        try await view.settle()
        let text: String
        switch code {
        case .gone: text = "This image is no longer in the history."
        case .unsupported, .tooLarge: text = "This kind of image cannot be shown here."
        default: text = "Could not load the image."
        }
        #expect(view.shows(text))
        let retryable = ![ChatMediaRefusalCode.gone, .unsupported, .tooLarge].contains(code)
        #expect((view.element("Try again") != nil) == retryable)
        if retryable {
            let initial = fixture.begins
            try await view.press("Try again")
            try await fixture.until { fixture.begins > initial }
        }
    }

    @Test func oneLineOlderPageAndConversationChange() async throws {
        let fixture = ChatMediaViewFixture()
        fixture.announce(fixture.items(3), more: true)
        let view = RenderedView(fixture.chat(oneLine: true), size: size)
        defer { view.close() }
        try await view.settle()
        #expect(view.element("3 images") != nil)
        #expect(fixture.begins == 0)
        try await view.press("Show older images")
        try await fixture.until { fixture.lists == 1 && fixture.snapshot?.items.count == 4 }
        #expect(fixture.begins == 0)
        try await view.press("4 images")
        try await fixture.until { fixture.begins == 1 }
        try await view.settle()
        #expect(view.element("Close") != nil)
        fixture.rotate()
        fixture.announce(fixture.items(1))
        try await view.settle()
        #expect(view.element("Close") == nil)
        #expect(view.element("1 image") != nil)
        #expect(fixture.snapshot?.items.count == 1)
    }

    @Test func viewerRetryRequestsFullBytesEvenIfPreviewIsCached() async throws {
        let fixture = ChatMediaViewFixture()
        let item = fixture.image(0)
        fixture.announce([item])
        fixture.fetchRefusal = .unavailable
        let view = RenderedView(fixture.chat(oneLine: true), size: size)
        defer { view.close() }
        try await view.press("1 image")
        try await fixture.until { fixture.snapshot?.items.first?.phase == .failed }
        fixture.store.storePreview(try #require(ChatMediaViewFixture.artwork(0)), key: fixture.key, ref: item.ref)
        fixture.fetchRefusal = nil
        try await view.press("Try again")
        try await fixture.until { fixture.begins == 2 }
        #expect(fixture.requestedRefs == [item.ref, item.ref])
        #expect(!view.shows("Could not load the image."))
    }

    @Test func retryWithoutARoutePublishesIdleThenRestoresFailure() async throws {
        let fixture = ChatMediaViewFixture()
        let item = fixture.image(0)
        fixture.announce([item])
        fixture.fetchRefusal = .unavailable
        fixture.store.loadChatMediaNow(machineID: fixture.key.machineID, sessionID: fixture.key.sessionID, ref: item.ref)
        try await fixture.until { fixture.snapshot?.items.first?.phase == .failed }
        fixture.store.chatMediaRoutes[fixture.endpoint] = nil
        fixture.store.loadChatMediaNow(machineID: fixture.key.machineID, sessionID: fixture.key.sessionID,
                                       ref: item.ref, retry: true)
        #expect(fixture.snapshot?.items.first?.phase == .idle)
        try await fixture.until { fixture.snapshot?.items.first?.phase == .failed }
    }

    @Test func showOlderImagesAppearsAboveItsUserMessage() async throws {
        let fixture = ChatMediaViewFixture()
        fixture.announce([fixture.image(0, origin: .person, entry: "person-a")], more: true)
        let rows = RemiTranscriptGrouping.rows(for: [.user(id: "person-a", text: "Look here")], pinnedEntryIDs: [])
        let view = RenderedView(fixture.chat(rows: rows), size: size)
        defer { view.close() }
        try await view.settle()
        let older = try #require(view.element("Show older images"))
        let image = try #require(view.element("Your image"))
        #expect(older.frame.minY > image.frame.maxY)
    }

    @Test func viewerArrowKeysEscapeAndReturnFocus() async throws {
        let fixture = ChatMediaViewFixture()
        fixture.announce(fixture.items(3))
        let view = RenderedView(fixture.chat().environment(\.controlActiveState, .key), size: size)
        defer { view.close() }
        let trigger = "Image from the agent, 1 of 3"
        try await view.settle()
        #expect(view.element(trigger)?.isFocused == false)
        try await view.press(trigger)
        #expect(view.shows("1 of 3"))
        #expect(view.element("Close")?.isFocused == true)
        try view.pressKey("\u{f703}", code: 124)
        try await view.settle()
        let movedRight = view.shows("2 of 3")
        #expect(movedRight)
        try view.pressKey("\u{f702}", code: 123)
        try await view.settle()
        #expect(view.shows("1 of 3"))
        try view.pressKey("\u{1b}", code: 53)
        try await view.settle()
        let didClose = view.element("Close") == nil
        #expect(didClose)
        #expect(view.element(trigger)?.isFocused == true)
    }

    @Test(arguments: [899, 900], [true, false])
    func viewerUsesSideAtNineHundredOnlyWhenAllowed(width: Int, sideAllowed: Bool) async throws {
        let fixture = ChatMediaViewFixture()
        fixture.announce(fixture.items(1))
        let view = RenderedView(fixture.chat(allowsSideViewer: sideAllowed),
                                size: CGSize(width: width, height: Int(size.height)))
        defer { view.close() }
        try await view.press("Image from the agent")
        #expect(view.element("Close") != nil)
        #expect(view.shows("Here is what the layout looks like.") == (sideAllowed && width >= 900))
    }

    @Test func lowDataModeSuppressesVisibleBeginsUntilItEnds() async throws {
        let fixture = ChatMediaViewFixture()
        fixture.announce(fixture.items(1))
        let view = RenderedView(fixture.chat(), size: size)
        defer { view.close() }
        try await view.settle()
        #expect(view.element("Image from the agent") != nil)
        #expect(fixture.begins == 0)
        fixture.constraints.continuation.yield(false)
        try await fixture.until { fixture.begins == 1 }
    }

    @Test func spinnerAppearsOnlyAfterFourHundredMilliseconds() async throws {
        let since = ProcessInfo.processInfo.systemUptime
        let view = RenderedView(RemiChatMediaSpinner(since: since), size: size)
        defer { view.close() }
        try await view.settle()
        try #require(ProcessInfo.processInfo.systemUptime - since < 0.4)
        #expect(!view.shows("Loading image"))
        try await Task.sleep(for: .seconds(max(0, since + 0.4 - ProcessInfo.processInfo.systemUptime)))
        try await view.settle()
        #expect(view.shows("Loading image"))
    }

    @Test func backgroundConcealsPreviewsAndRestoresTheOpenSelection() async throws {
        let fixture = ChatMediaViewFixture()
        let items = fixture.items(3)
        fixture.announce(items)
        for (index, item) in items.enumerated() {
            fixture.store.storePreview(try #require(ChatMediaViewFixture.artwork(index)), key: fixture.key, ref: item.ref)
        }
        let view = RenderedView(fixture.chat(), size: size)
        defer { view.close() }
        try await view.settle()
        let trigger = "Image from the agent, 2 of 3"
        let frame = try #require(view.element(trigger)).frame
        let shown = try view.darkSamples(view.bitmap(), in: frame)
        fixture.scenePhase = .background
        try await view.settle()
        let concealed = try view.darkSamples(view.bitmap(), in: frame)
        #expect(shown > concealed)
        fixture.scenePhase = .active
        try await view.press(trigger)
        #expect(view.shows("2 of 3"))
        fixture.scenePhase = .background
        try await view.settle()
        #expect(view.element("Close") == nil)
        fixture.scenePhase = .active
        try await view.settle()
        #expect(view.shows("2 of 3"))
        #expect(view.element("Close") != nil)
    }

    @Test func imagesInChatSettingControlsTheTranscript() async throws {
        let suite = "ChatMediaViewTests.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let fixture = ChatMediaViewFixture()
        fixture.announce(fixture.items(1))
        let view = RenderedView(VStack {
            RemiChatMediaSetting().pickerStyle(.radioGroup)
            fixture.chat(oneLine: nil)
        }.defaultAppStorage(defaults), size: size)
        defer { view.close() }
        try await view.settle()
        #expect(view.shows("Images in chat"))
        #expect(view.element("Image from the agent") != nil)
        let oneLine = try #require(view.element("One line", role: .radioButton))
        oneLine.press()
        try await view.settle()
        #expect(defaults.bool(forKey: "remi.chat-media.one-line"))
        #expect(view.element("1 image") != nil)
        let previews = try #require(view.element("Small previews", role: .radioButton))
        previews.press()
        try await view.settle()
        #expect(!defaults.bool(forKey: "remi.chat-media.one-line"))
        #expect(view.element("Image from the agent") != nil)
    }

    @Test func equalUserTextStaysWithItsOwnImage() async throws {
        let fixture = ChatMediaViewFixture()
        fixture.store.setChatMediaEager(false)
        let items = [fixture.image(0, origin: .person, entry: "person-a"),
                     fixture.image(1, origin: .person, entry: "person-b")]
        fixture.announce(items)
        let rows = RemiTranscriptGrouping.rows(for: [.user(id: "person-a", text: "Look here"),
                                                     .user(id: "person-b", text: "Look here")], pinnedEntryIDs: [])
        let view = RenderedView(fixture.chat(rows: rows), size: size)
        defer { view.close() }
        try await view.settle()
        func pressImage(at index: Int) throws {
            let buttons = view.elements.filter { $0.text == "Your image" && $0.role == NSAccessibility.Role.button.rawValue }
                .sorted { $0.frame.minY > $1.frame.minY }
            try #require(buttons.count == 2)
            buttons[index].press()
        }
        try pressImage(at: 1)
        try await fixture.until { fixture.requestedRefs == [items[1].ref] }
        try await view.press("Close")
        try pressImage(at: 0)
        try await fixture.until { fixture.requestedRefs == [items[1].ref, items[0].ref] }
    }

    @Test func scrollingTwoHundredImagesMeasuresPreviewCosts() async throws {
        let fixture = ChatMediaViewFixture()
        let entries = (0..<200).map { RemiTranscriptEntry.agent(id: "entry-\($0)", text: "Look here") }
        for page in 0..<7 {
            fixture.announce((0..<32).map { page * 32 + $0 }.filter { $0 < 200 }.map {
                fixture.image($0, origin: .agent, entry: "entry-\($0)")
            })
        }
        let rows = RemiTranscriptGrouping.rows(for: entries, pinnedEntryIDs: [])
        let view = RenderedView(fixture.chat(rows: rows), size: size)
        defer { view.close() }
        var peak = 0
        try await view.settle()
        for index in entries.indices {
            if index % 4 == 0 { fixture.scrollID = entries[index].id }
            let ref = fixture.image(index, origin: .agent, entry: entries[index].id).ref
            let next = try #require(ChatMediaViewFixture.artwork(index, side: 512))
            fixture.store.storePreview(next, key: fixture.key, ref: ref)
            let cache = try #require(fixture.store.chatMediaPreviewCache)
            peak = max(peak, cache.accountedBytes)
            #expect(peak <= cache.maxBytes)
            if index % 24 == 0 { try await view.settle() }
        }
        let items = try #require(fixture.snapshot?.items)
        try #require(items.count == 200)
        let cache = try #require(fixture.store.chatMediaPreviewCache)
        func preview(_ index: Int) -> CGImage? {
            fixture.store.chatMediaPreview(machineID: fixture.key.machineID, sessionID: fixture.key.sessionID, ref: items[index].ref)
        }
        #expect(preview(0) == nil)
        #expect(preview(199) != nil)
        let retained = items.indices.compactMap(preview).reduce(0) { $0 + $1.bytesPerRow * $1.height }
        #expect(retained <= 48 * 1024 * 1024)
        #expect(retained <= cache.accountedBytes)
        print("Chat media scroll: peak cache pixel cost \(peak) bytes across \(items.count) images")
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_CHAT_MEDIA_RENDER_DIR"] != nil))
    func macPictures() async throws {
        let directory = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["REMI_CHAT_MEDIA_RENDER_DIR"]))
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"
            for mode in ["one", "three", "nine", "waiting", "refused", "line", "viewer", "wide-viewer", "settings"] {
                let fixture = ChatMediaViewFixture()
                let count = mode == "nine" ? 9 : (["three", "line", "viewer", "wide-viewer"].contains(mode) ? 3 : 1)
                let items = fixture.items(count)
                fixture.announce(items, more: mode == "nine")
                if mode == "refused" {
                    fixture.fetchRefusal = .unsupported
                    fixture.store.loadChatMediaNow(machineID: fixture.key.machineID, sessionID: fixture.key.sessionID, ref: items[0].ref)
                    try await fixture.until { fixture.snapshot?.items[0].phase == .unsupported }
                } else if mode == "waiting" {
                    fixture.store.loadChatMediaNow(machineID: fixture.key.machineID, sessionID: fixture.key.sessionID, ref: items[0].ref)
                    try await fixture.until { fixture.begins == 1 }
                    try await Task.sleep(for: .milliseconds(410))
                } else {
                    let cache = ChatMediaPreviewCache()
                    fixture.store.chatMediaPreviewCache = cache
                    for (index, item) in items.enumerated() {
                        cache.store(try #require(ChatMediaViewFixture.artwork(index)), machineID: fixture.key.machineID,
                                    sessionID: fixture.key.sessionID, ref: item.ref)
                    }
                }
                let wide = mode == "wide-viewer"
                let view = RenderedView(Group {
                    if mode == "settings" { Form { RemiChatMediaSetting() }.padding(20) }
                    else { fixture.chat(oneLine: mode == "line") }
                }, size: wide ? CGSize(width: 1020, height: size.height) : size, scheme: scheme)
                defer { view.close() }
                try await view.settle()
                if mode == "viewer" || wide {
                    try await view.press("Image from the agent, 1 of 3")
                    #expect(view.shows("Here is what the layout looks like.") == wide)
                    #expect(view.element("Close") != nil)
                }
                let png = try #require(try view.bitmap().representation(using: .png, properties: [:]))
                try png.write(to: directory.appendingPathComponent("mac-\(mode)-\(suffix).png"))
            }
        }
    }
}

private extension ChatMediaPhase {
    var historyIsRefused: Bool { isFinalRefusal || self == .failed }
}

@MainActor
@Observable
private final class ChatMediaViewFixture {
    let store: MachineStore
    let key: MachineSessionKey
    let endpoint = MachineEndpoint(host: "127.0.0.1", port: 19901, secure: true)
    let generation = UUID()
    let socket = UUID()
    let constraints = AsyncStream<Bool>.makeStream(bufferingPolicy: .bufferingNewest(1))
    var scenePhase: ScenePhase = .active
    var scrollID: String?
    var fetchRefusal: ChatMediaRefusalCode?
    var requestedRefs: [String] = []
    var begins: Int { requestedRefs.count }
    var lists = 0

    var snapshot: SessionChatMediaSnapshot? {
        store.chatMedia(machineID: key.machineID, sessionID: key.sessionID)
    }

    init() {
        constraints.continuation.yield(true)
        store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        key = MachineSessionKey(machineID: store.machines[0].id, sessionID: UUID().uuidString.lowercased())
        store.connectionGenerations[endpoint] = generation
        store.parentByConnection[endpoint] = endpoint
        store.routeBySession[key] = endpoint
        store.receive(.chatMediaAdmission(socket: socket, isRelay: false, hub: nil, authorityKey: nil),
                      from: endpoint, generation: generation)
        store.receive(.chatMediaSession(sessionID: key.sessionID,
                                        ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
                                        binding: .init(harness: "claude", harnessSessionId: "first"),
                                        attachState: "attached", socket: socket), from: endpoint, generation: generation)
        store.ownedChatMediaSend = { [weak self] _, message, shouldSend in
            guard let self, shouldSend() else { return .cancelled }
            switch message {
            case .fetchBegin(let begin):
                requestedRefs.append(begin.ref)
                if let fetchRefusal {
                    let response = ChatMediaMessage.refused(.init(header: header, requestId: begin.header.id,
                                                                 operation: .fetchBegin, code: fetchRefusal))
                    Task { send(response) }
                }
            case .listRequest(let list):
                lists += 1
                Task { announce([image(40)], request: list.header.id) }
            default: break
            }
            return .sent
        }
    }

    var header: WireHeader {
        WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(), sessionId: key.sessionID)
    }

    func image(_ index: Int, origin: ChatMediaOrigin = .tool, entry: String? = "tool-2") -> ChatMediaItem {
        ChatMediaItem(ref: "view-\(index)", entryUuid: origin == .tool ? "result-\(index)" : entry ?? "entry-\(index)",
                      at: WireTimestamp.string(), origin: origin, mediaType: .png, byteLength: 100,
                      width: 400, height: 300, afterEntryUuid: entry)
    }

    func items(_ count: Int) -> [ChatMediaItem] { (0..<count).map { image($0) } }

    func send(_ message: ChatMediaMessage) {
        store.receive(.chatMedia(message, socket: socket), from: endpoint, generation: generation)
    }

    func announce(_ items: [ChatMediaItem], request: String? = nil, more: Bool = false) {
        send(.items(.init(header: header, requestId: request, items: items, final: true, more: more)))
    }

    func rotate() {
        store.receive(.chatMediaSession(sessionID: key.sessionID,
                                        ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
                                        binding: .init(harness: "claude", harnessSessionId: "second"),
                                        attachState: "attached", socket: socket), from: endpoint, generation: generation)
    }

    func until(seconds: Int = 4, _ ready: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while !ready(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(15)) }
        try #require(ready())
    }

    func chat(rows: [RemiTranscriptRow]? = nil, oneLine: Bool? = false, allowsSideViewer: Bool = true) -> some View {
        let tools = (0..<3).map { RemiTranscriptEntry.tool(id: "tool-\($0)", name: "Read", summary: "") }
        let entries = tools + [.agent(id: "reply", text: "Here is what the layout looks like.")]
        return surface(rows ?? RemiTranscriptGrouping.rows(for: entries, pinnedEntryIDs: []))
            .modifier(RemiChatMediaScreen(store: store, session: key, allowsSideViewer: allowsSideViewer,
                                          oneLineOverride: oneLine, constrainedUpdates: { self.constraints.stream }))
            .modifier(FixtureScenePhase(fixture: self))
    }

    private func surface(_ rows: [RemiTranscriptRow]) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    RemiTranscriptRowsView(rows: rows, expandedEntryIDs: .constant([])) {
                        RemiTranscriptEntryView(entry: $0)
                    }
                }
                .padding(16)
            }
            .onChange(of: self.scrollID) { _, id in if let id { proxy.scrollTo(id, anchor: .top) } }
        }
    }

    static func artwork(_ index: Int, side: Int = 400) -> CGImage? {
        let height = side * 3 / 4
        guard let canvas = CGContext(data: nil, width: side, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                     space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { return nil }
        let scale = CGFloat(side) / 400
        canvas.scaleBy(x: scale, y: scale)
        let colors: [[CGFloat]] = [[0.21, 0.43, 0.56], [0.62, 0.36, 0.25], [0.27, 0.49, 0.36]]
        let hue = colors[index % colors.count]
        canvas.setFillColor(red: hue[0], green: hue[1], blue: hue[2], alpha: 1)
        canvas.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
        canvas.setFillColor(red: 0.95, green: 0.94, blue: 0.88, alpha: 1)
        canvas.fill(CGRect(x: 36, y: 36, width: 328, height: 228))
        for tick in 0..<8 {
            canvas.setFillColor(red: hue[0], green: hue[1], blue: hue[2], alpha: 1)
            canvas.fill(CGRect(x: 58 + tick * 36, y: 55, width: 20, height: 38 + (tick * 23 + index * 14) % 126))
        }
        return canvas.makeImage()
    }
}

private struct FixtureScenePhase: ViewModifier {
    let fixture: ChatMediaViewFixture

    func body(content: Content) -> some View {
        content.environment(\.scenePhase, fixture.scenePhase)
    }
}
#endif
