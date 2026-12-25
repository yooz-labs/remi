import ImageIO
import RemiKit
import SwiftUI

struct RemiChatMediaViewer: View {
    let context: RemiChatMediaContext
    let selection: RemiChatMediaSelection
    let select: (Int) -> Void
    let retry: () -> Void
    let close: () -> Void
    let modal: Bool
    @FocusState private var closeFocused: Bool
    @AccessibilityFocusState private var accessibilityCloseFocused: Bool

    var body: some View {
        VStack(spacing: 10) {
            HStack {
                Spacer()
                Button("Close", systemImage: "xmark", action: close)
                    .labelStyle(.iconOnly)
                    .buttonStyle(RemiSmallTouchButtonStyle(minimumSize: 44))
                    #if os(macOS)
                    .focusable()
                    #endif
                    .focused($closeFocused)
                    .accessibilityFocused($accessibilityCloseFocused)
            }
            RemiChatMediaViewerImage(context: context, selection: selection, retry: retry, move: move, close: close)
                .id(selection.id)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if selection.historyRefs.count > 1 {
                HStack {
                    arrow("Previous image", symbol: "chevron.left", delta: -1)
                    Text("\(selection.historyPosition + 1) of \(selection.historyRefs.count)")
                        .font(.footnote.monospacedDigit())
                    arrow("Next image", symbol: "chevron.right", delta: 1)
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(.white)
        .environment(\.colorScheme, .dark)
        .background(Color.black.ignoresSafeArea())
        .accessibilityAddTraits(modal ? .isModal : [])
        .accessibilityAction(.escape, close)
        .onKeyPress(.escape) { close(); return .handled }
        .onKeyPress(.leftArrow) {
            guard !selection.historyRefs.isEmpty else { return .ignored }
            move(-1)
            return .handled
        }
        .onKeyPress(.rightArrow) {
            guard !selection.historyRefs.isEmpty else { return .ignored }
            move(1)
            return .handled
        }
        .onAppear {
            closeFocused = true
            accessibilityCloseFocused = true
        }
    }

    private func move(_ delta: Int) {
        guard !selection.historyRefs.isEmpty else { return }
        select(selection.historyPosition + delta)
    }

    private func arrow(_ title: String, symbol: String, delta: Int) -> some View {
        Button(title, systemImage: symbol) { move(delta) }
            .labelStyle(.iconOnly)
            .buttonStyle(RemiSmallTouchButtonStyle(minimumSize: 44))
            .disabled(!selection.historyRefs.indices.contains(selection.historyPosition + delta))
    }
}

private struct RemiChatMediaViewerImage: View {
    let context: RemiChatMediaContext
    let selection: RemiChatMediaSelection
    let retry: () -> Void
    let move: (Int) -> Void
    let close: () -> Void
    @State private var image: CGImage?
    @State private var ownFailureMessage: String?
    @State private var scale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @GestureState private var magnification: CGFloat?
    @GestureState private var drag: CGSize = .zero

    private var item: ChatMediaItemState? {
        guard case .history(let selectionOwner, let refs, let position) = selection.source else { return nil }
        let snapshot = context.snapshot
        guard snapshot?.presentationID == selectionOwner else { return nil }
        return snapshot?.items.first { $0.ref == refs[position] }
    }

    private var ownPresentationID: String? {
        if case .own(let presentationID, _) = selection.source { return presentationID }
        return nil
    }

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let viewport = RemiChatMediaViewerMotion.viewport(
                scale: scale, magnification: magnification, size: size,
                offset: CGSize(width: offset.width + drag.width, height: offset.height + drag.height))
            ZStack {
                if let item {
                    if item.historyImageError != nil {
                        RemiChatMediaError(item: item, retry: retry)
                            .padding(12)
                    } else if let displayed = image ?? context.preview(item.ref) {
                        Image(decorative: displayed, scale: 1)
                            .resizable().scaledToFit()
                            .frame(width: size.width, height: size.height)
                            .scaleEffect(viewport.zoom)
                            .offset(viewport.offset)
                            .accessibilityHidden(false)
                            .accessibilityLabel(item.historyImageLabel(position: selection.historyPosition,
                                                                        count: selection.historyRefs.count))
                            .accessibilityIdentifier("history-image-viewer")
                    } else {
                        RemiChatMediaSpinner(since: item.loadingSince)
                    }
                } else if let presentationID = ownPresentationID {
                    let rowFailedMessage = context.ownImage(presentationID)?.phase == .failed
                        ? "Could not open this image."
                        : nil
                    if let failureMessage = ownFailureMessage ?? rowFailedMessage {
                        Text(failureMessage)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .padding(12)
                    } else if let displayed = image ?? context.ownPreview(presentationID) {
                        Image(decorative: displayed, scale: 1)
                            .resizable().scaledToFit()
                            .frame(width: size.width, height: size.height)
                            .scaleEffect(viewport.zoom)
                            .offset(viewport.offset)
                            .accessibilityHidden(false)
                            .accessibilityLabel("Your image")
                            .accessibilityIdentifier("own-image-viewer")
                    } else {
                        ProgressView().controlSize(.small).tint(.secondary)
                            .accessibilityLabel("Loading image")
                    }
                }
            }
            .frame(width: size.width, height: size.height)
            .clipped()
            .contentShape(.rect)
            .onTapGesture(count: 2) {
                scale = scale == 1 ? 2 : 1
                offset = .zero
            }
            .gesture(MagnifyGesture().simultaneously(with: DragGesture(minimumDistance: 20))
                .updating($magnification) { value, current, _ in
                    if let pinch = value.first { current = pinch.magnification }
                }
                .updating($drag) { value, current, _ in
                    if value.first == nil, scale > 1, let translation = value.second?.translation {
                        current = translation
                    }
                }
                .onEnded { value in
                    if let pinch = value.first {
                        scale = RemiChatMediaViewerMotion.zoom(scale * pinch.magnification)
                        offset = RemiChatMediaViewerMotion.clamp(offset, size: size, zoom: scale)
                    }
                    if let delta = value.second?.translation {
                        endDrag(delta, size: size, pinching: value.first != nil || magnification != nil)
                    }
                })
        }
        .task {
            switch selection.source {
            case .history(_, let refs, let position):
                let ref = refs[position]
                guard let before = item, before.historyImageError == nil else { return }
                let bytes = await context.store.loadChatMediaBytes(machineID: context.key.machineID,
                                                                    sessionID: context.key.sessionID,
                                                                    ref: ref, whileOpen: true)
                guard !Task.isCancelled, let bytes, let current = item, current.item == before.item,
                      current.historyImageError == nil else { return }
                let decoded = await Task.detached(priority: .userInitiated) {
                    let options: [CFString: Any] = [
                        kCGImageSourceCreateThumbnailFromImageAlways: true,
                        kCGImageSourceCreateThumbnailWithTransform: true,
                        kCGImageSourceThumbnailMaxPixelSize: ChatMediaLimits.imageSide,
                        kCGImageSourceShouldCacheImmediately: true
                    ]
                    guard let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil as CGImage? }
                    return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
                }.value
                guard !Task.isCancelled, let current = item, current.item == before.item,
                      current.historyImageError == nil else { return }
                image = decoded
            case .own(let presentationID, let token):
                let result = await context.store.loadOwnImageForViewer(
                    selectionID: selection.id,
                    presentationID: presentationID,
                    token: token,
                    session: context.key
                )
                guard !Task.isCancelled else { return }
                switch result {
                case .loaded(let decoded):
                    image = decoded
                    ownFailureMessage = nil
                case .budgetRefused:
                    ownFailureMessage = "Not enough memory to open this image right now."
                case .failed:
                    ownFailureMessage = "Could not open this image."
                case .cancelled:
                    break
                }
            }
        }
        .onDisappear {
            if ownPresentationID != nil {
                image = nil
                context.store.releaseOwnImageViewerDisplay(forSelectionID: selection.id)
            }
        }
    }

    private func endDrag(_ delta: CGSize, size: CGSize, pinching: Bool) {
        switch RemiChatMediaViewerMotion.dragAction(delta, scale: scale, pinching: pinching) {
        case .none: break
        case .pan:
            offset = RemiChatMediaViewerMotion.clamp(
                CGSize(width: offset.width + delta.width, height: offset.height + delta.height),
                size: size, zoom: scale)
        case .close: close()
        case .move(let step): move(step)
        }
    }
}

enum RemiChatMediaViewerMotion {
    enum DragAction: Equatable {
        case none, pan, close, move(Int)
    }

    static func zoom(_ value: CGFloat) -> CGFloat { min(5, max(1, value)) }

    static func viewport(scale: CGFloat, magnification: CGFloat?, size: CGSize,
                         offset: CGSize) -> (zoom: CGFloat, offset: CGSize) {
        let liveZoom = zoom(scale * (magnification ?? 1))
        return (liveZoom, clamp(offset, size: size, zoom: liveZoom))
    }

    static func clamp(_ point: CGSize, size: CGSize, zoom: CGFloat) -> CGSize {
        let x = size.width * (zoom - 1) / 2
        let y = size.height * (zoom - 1) / 2
        return CGSize(width: max(-x, min(x, point.width)), height: max(-y, min(y, point.height)))
    }

    static func dragAction(_ delta: CGSize, scale: CGFloat, pinching: Bool) -> DragAction {
        guard !pinching else { return .none }
        if scale > 1 { return .pan }
        if delta.height > 60, delta.height > abs(delta.width) { return .close }
        if abs(delta.width) > 45, abs(delta.width) > abs(delta.height) {
            return .move(delta.width < 0 ? 1 : -1)
        }
        return .none
    }
}
