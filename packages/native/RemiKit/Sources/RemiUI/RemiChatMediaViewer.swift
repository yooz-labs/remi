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
                    .focused($closeFocused)
                    .accessibilityFocused($accessibilityCloseFocused)
            }
            RemiChatMediaViewerImage(context: context, selection: selection, retry: retry, move: move, close: close)
                .id(selection.id)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if selection.refs.count > 1 {
                HStack {
                    arrow("Previous image", symbol: "chevron.left", delta: -1)
                    Text("\(selection.position + 1) of \(selection.refs.count)")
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
        .onKeyPress(.leftArrow) { move(-1); return .handled }
        .onKeyPress(.rightArrow) { move(1); return .handled }
        .onAppear {
            closeFocused = true
            accessibilityCloseFocused = true
        }
    }

    private func move(_ delta: Int) { select(selection.position + delta) }

    private func arrow(_ title: String, symbol: String, delta: Int) -> some View {
        Button(title, systemImage: symbol) { move(delta) }
            .labelStyle(.iconOnly)
            .buttonStyle(RemiSmallTouchButtonStyle(minimumSize: 44))
            .disabled(!selection.refs.indices.contains(selection.position + delta))
    }
}

private struct RemiChatMediaViewerImage: View {
    let context: RemiChatMediaContext
    let selection: RemiChatMediaSelection
    let retry: () -> Void
    let move: (Int) -> Void
    let close: () -> Void
    @State private var image: CGImage?
    @State private var scale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @GestureState private var magnification: CGFloat = 1
    @GestureState private var drag: CGSize = .zero

    private var item: ChatMediaItemState? {
        let snapshot = context.snapshot
        guard snapshot?.presentationID == selection.owner else { return nil }
        return snapshot?.items.first { $0.ref == selection.ref }
    }

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            ZStack {
                if let item {
                    if item.historyImageError != nil {
                        RemiChatMediaError(item: item, retry: retry)
                            .padding(12)
                    } else if let displayed = image ?? context.preview(item.ref) {
                        Image(decorative: displayed, scale: 1)
                            .resizable().scaledToFit()
                            .frame(width: size.width, height: size.height)
                            .scaleEffect(zoom(scale * magnification))
                            .offset(clamp(CGSize(width: offset.width + drag.width, height: offset.height + drag.height),
                                          size: size))
                            .accessibilityHidden(false)
                            .accessibilityLabel(item.historyImageLabel(position: selection.position,
                                                                        count: selection.refs.count))
                            .accessibilityIdentifier("history-image-viewer")
                    } else {
                        RemiChatMediaSpinner(since: item.loadingSince)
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
            .gesture(MagnifyGesture()
                .updating($magnification) { value, current, _ in current = value.magnification }
                .onEnded {
                    scale = zoom(scale * $0.magnification)
                    offset = clamp(offset, size: size)
                })
            .simultaneousGesture(DragGesture(minimumDistance: 20)
                .updating($drag) { value, current, _ in if scale > 1 { current = value.translation } }
                .onEnded { endDrag($0.translation, size: size) })
        }
        .task {
            guard let before = item, before.historyImageError == nil else { return }
            let bytes = await context.store.loadChatMediaBytes(machineID: context.key.machineID,
                                                                sessionID: context.key.sessionID,
                                                                ref: selection.ref, whileOpen: true)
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
        }
    }

    private func zoom(_ value: CGFloat) -> CGFloat { min(5, max(1, value)) }

    private func clamp(_ point: CGSize, size: CGSize) -> CGSize {
        let x = size.width * (scale - 1) / 2
        let y = size.height * (scale - 1) / 2
        return CGSize(width: max(-x, min(x, point.width)), height: max(-y, min(y, point.height)))
    }

    private func endDrag(_ delta: CGSize, size: CGSize) {
        if scale > 1 {
            offset = clamp(CGSize(width: offset.width + delta.width, height: offset.height + delta.height), size: size)
        } else if delta.height > 60, delta.height > abs(delta.width) {
            close()
        } else if abs(delta.width) > 45, abs(delta.width) > abs(delta.height) {
            move(delta.width < 0 ? 1 : -1)
        }
    }
}
