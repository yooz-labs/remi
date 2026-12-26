import RemiKit
import SwiftUI

enum RemiChatMediaTileSize {
    static func single(width pixelsWide: Int?, height pixelsHigh: Int?) -> CGSize {
        guard let pixelsWide, let pixelsHigh, pixelsWide > 0, pixelsHigh > 0 else {
            return CGSize(width: 112, height: 112)
        }
        let width = CGFloat(pixelsWide)
        let height = CGFloat(pixelsHigh)
        let scale = min(1, 200 / width, 112 / height)
        return CGSize(width: max(44, (width * scale).rounded()), height: max(44, (height * scale).rounded()))
    }
}

extension ChatMediaItemState {
    var historyImageError: String? {
        switch phase {
        case .gone: "This image is no longer in the history."
        case .unsupported, .tooLarge: "This kind of image cannot be shown here."
        case .failed: "Could not load the image."
        case .idle, .loading: nil
        }
    }

    func historyImageLabel(position: Int, count: Int) -> String {
        if item.origin == .person { return "Your image" }
        return count == 1 ? "Image from the agent" : "Image from the agent, \(position + 1) of \(count)"
    }

    func historyImageSize(single: Bool) -> CGSize {
        if single { return RemiChatMediaTileSize.single(width: item.width, height: item.height) }
        guard let pixelsWide = item.width, let pixelsHigh = item.height, pixelsWide > 0, pixelsHigh > 0 else {
            return CGSize(width: 68, height: 68)
        }
        return CGSize(width: min(160, max(44, (CGFloat(pixelsWide) / CGFloat(pixelsHigh) * 68).rounded())), height: 68)
    }
}

struct RemiChatMediaStrip: View {
    let strip: PlacedChatMediaStrip
    let context: RemiChatMediaContext
    @State private var width: CGFloat = 0

    private var alignment: Alignment { strip.align == .end ? .trailing : .leading }

    static func fit(_ widths: [CGFloat], room: CGFloat) -> Int {
        let count = widths.count
        guard count > 1, widths.reduce(0, +) + CGFloat(count - 1) * 8 > room else { return count }
        var used: CGFloat = 0
        for (index, width) in widths.dropLast().enumerated() {
            used += width + (index == 0 ? 0 : 8)
            if used + 8 + 56 > room { return max(1, index) }
        }
        return count - 1
    }

    var body: some View {
        if let first = strip.items.first {
            Group {
                if context.oneLine {
                    trigger("line", position: 0) {
                        Label(strip.items.count == 1 ? "1 image" : "\(strip.items.count) images",
                              systemImage: "photo")
                            .font(.footnote)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(.quaternary, in: .rect(cornerRadius: 6))
                            .frame(minHeight: 44)
                    }
                } else if strip.items.count == 1 {
                    if first.historyImageError != nil {
                        RemiChatMediaError(item: first) { context.retry(first.ref) }
                    } else {
                        tile(first, position: 0, single: true)
                    }
                } else {
                    multiple
                }
            }
            .padding(.top, 4)
            .frame(maxWidth: .infinity, alignment: alignment)
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        }
    }

    private var multiple: some View {
        let fit = Self.fit(strip.items.map { $0.historyImageSize(single: false).width }, room: width)
        let more = strip.items.count - fit
        return HStack(spacing: 8) {
            ForEach(Array(strip.items.prefix(fit).enumerated()), id: \.element.ref) { index, item in
                tile(item, position: index, single: false)
            }
            if more > 0 {
                trigger("more", position: fit) {
                    Text("+\(more)").font(.footnote.monospacedDigit().weight(.medium))
                        .frame(width: 56, height: 68)
                        .modifier(RemiChatMediaTileSurface())
                }
                .accessibilityLabel("Show \(more) more \(more == 1 ? "image" : "images")")
            }
        }
    }

    private func tile(_ item: ChatMediaItemState, position: Int, single: Bool) -> some View {
        let size = item.historyImageSize(single: single)
        return trigger("tile:\(item.ref)", position: position) {
            RemiChatMediaTile(item: item, context: context)
                .frame(width: size.width, height: size.height)
                .modifier(RemiChatMediaTileSurface())
        }
        .accessibilityLabel(item.historyImageLabel(position: position, count: strip.items.count))
        .accessibilityValue(item.historyImageError ?? "")
    }

    private func trigger<Label: View>(_ kind: String, position: Int, @ViewBuilder label: () -> Label) -> some View {
        RemiChatMediaTrigger(id: "\(strip.id):\(kind)", context: context, action: { id in
            context.open(strip.items, position, id)
        }, label: label())
    }
}

private struct RemiChatMediaOneLineLabel: View {
    let count: Int

    var countText: String { count == 1 ? "1 image" : "\(count) images" }

    var body: some View {
        Label(countText, systemImage: "photo")
            .font(.footnote)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(.quaternary, in: .rect(cornerRadius: 6))
    }
}

struct RemiOwnImageStrip: View {
    let state: OwnSentImageState
    let context: RemiChatMediaContext

    private var countText: String { state.count == 1 ? "1 image" : "\(state.count) images" }

    var body: some View {
        Group {
            if context.oneLine {
                if state.canOpen {
                    RemiChatMediaTrigger(
                        id: "own:\(state.presentationID):line",
                        context: context,
                        action: { id in context.openOwn(state.presentationID, id) },
                        label: RemiChatMediaOneLineLabel(count: state.count).frame(minHeight: 44)
                    )
                    .accessibilityLabel(countText)
                } else {
                    countOnly
                }
            } else if state.canOpen {
                let size = RemiChatMediaTileSize.single(width: state.pixelWidth, height: state.pixelHeight)
                RemiChatMediaTrigger(
                    id: "own:\(state.presentationID):tile",
                    context: context,
                    action: { id in context.openOwn(state.presentationID, id) },
                    label: RemiOwnImageTile(state: state, context: context)
                        .frame(width: size.width, height: size.height)
                        .modifier(RemiChatMediaTileSurface())
                )
                .accessibilityLabel("Your image")
            } else {
                countOnly
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var countOnly: some View {
        RemiChatMediaOneLineLabel(count: state.count)
            .foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(countText)
    }
}

private struct RemiOwnImageTile: View {
    let state: OwnSentImageState
    let context: RemiChatMediaContext

    private var shouldDecode: Bool { context.visible && !context.oneLine && state.canOpen }

    var body: some View {
        ZStack {
            if context.visible, let image = context.ownPreview(state.presentationID) {
                Image(decorative: image, scale: 1).resizable().scaledToFit()
                    .accessibilityIdentifier("own-image-preview")
            } else {
                Color.clear
            }
        }
        .accessibilityHidden(true)
        .onChange(of: shouldDecode, initial: true) { _, decode in
            if decode { context.requestOwnPreview(state.presentationID) }
        }
        .onChange(of: state.openToken) { _, token in
            if token != nil, shouldDecode { context.requestOwnPreview(state.presentationID) }
        }
    }
}

private struct RemiChatMediaTile: View {
    let item: ChatMediaItemState
    let context: RemiChatMediaContext
    @State private var onScreen = false

    private var requestsPreview: Bool {
        onScreen && context.automatic
    }

    var body: some View {
        ZStack {
            if onScreen, let image = context.preview(item.ref) {
                Image(decorative: image, scale: 1).resizable().scaledToFit()
                    .accessibilityIdentifier("history-image-preview")
            } else if item.historyImageError != nil {
                Image(systemName: item.phase == .failed ? "exclamationmark.triangle" : "photo.badge.exclamationmark")
                    .foregroundStyle(.secondary)
            } else {
                RemiChatMediaSpinner(since: item.loadingSince)
            }
        }
        .accessibilityHidden(true)
        .onScrollVisibilityChange(threshold: 0.01) { onScreen = $0 }
        .onChange(of: requestsPreview, initial: true) { _, shown in context.setVisible(item.ref, shown) }
        .onChange(of: context.owner) { _, _ in
            if requestsPreview { context.setVisible(item.ref, true) }
        }
        .onDisappear { context.setVisible(item.ref, false) }
    }
}

private struct RemiChatMediaTrigger<Label: View>: View {
    let id: String
    let context: RemiChatMediaContext
    let action: (String) -> Void
    let label: Label
    @FocusState private var focused: Bool
    @AccessibilityFocusState private var accessibilityFocused: Bool

    var body: some View {
        Button { action(id) } label: { label.contentShape(.rect) }
            .buttonStyle(.plain)
            .foregroundStyle(.primary)
            #if os(macOS)
            .focusable()
            #endif
            .focused($focused)
            .accessibilityFocused($accessibilityFocused)
            .onChange(of: context.returnFocus) { _, returned in
                if returned == id {
                    focused = true
                    accessibilityFocused = true
                }
            }
    }
}

private struct RemiChatMediaTileSurface: ViewModifier {
    @Environment(\.displayScale) private var displayScale

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 7)
        content
            .background(.quaternary)
            .clipShape(shape)
            .overlay { shape.strokeBorder(.primary.opacity(0.16), lineWidth: 1 / displayScale) }
    }
}

struct RemiChatMediaSpinner: View {
    let since: TimeInterval?
    @State private var showing: TimeInterval?

    var body: some View {
        ZStack {
            Color.clear
            if let since, showing == since {
                ProgressView().controlSize(.small).tint(.secondary)
                    .accessibilityLabel("Loading image")
            }
        }
        .task(id: since) {
            guard let since else { return }
            let remaining = 0.4 + since - ProcessInfo.processInfo.systemUptime
            if remaining > 0 {
                do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
            }
            guard !Task.isCancelled else { return }
            showing = since
        }
    }
}

struct RemiChatMediaError: View {
    let item: ChatMediaItemState
    let retry: () -> Void

    var body: some View {
        if let message = item.historyImageError {
            VStack(alignment: .leading, spacing: 0) {
                Text(message).font(.footnote).foregroundStyle(.secondary)
                if item.phase == .failed {
                    Button("Try again", action: retry)
                        .buttonStyle(RemiSmallTouchButtonStyle(minimumSize: 44))
                        .foregroundStyle(.primary)
                }
            }
            .padding(8)
            .background(.quaternary, in: .rect(cornerRadius: 6))
        }
    }
}

struct RemiChatMediaOlder: View {
    let context: RemiChatMediaContext

    var body: some View {
        if let snapshot = context.snapshot {
            VStack(spacing: 2) {
                Button(snapshot.loadingMore ? "Loading older images…" : "Show older images") {
                    guard context.snapshot?.presentationID == context.owner else { return }
                    context.store.loadOlderChatMedia(machineID: context.key.machineID, sessionID: context.key.sessionID)
                }
                .buttonStyle(RemiSmallTouchButtonStyle(minimumSize: 44))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .disabled(snapshot.loadingMore)
                if snapshot.moreError, !snapshot.loadingMore {
                    Text("Could not load older images.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }
}
