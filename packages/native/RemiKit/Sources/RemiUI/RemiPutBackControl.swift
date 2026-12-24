import RemiKit
import SwiftUI

/// The one action of a refused message that its row keeps, because the draft had changed by then. It
/// fills the empty message box and sends nothing.
struct RemiPutBackControl: View {
    let state: RemiOutgoingState
    let onPutBack: (() -> Void)?

    nonisolated static let title = "Put back in the message box"
    nonisolated static let textTitle = "Put the text back in the message box"
    nonisolated static let imageDropped = "Its image is gone. Add it again to send it."
    nonisolated static let waiting = "Empty the message box to put this message back."

    var body: some View {
        if state.imageDropped { note(Self.imageDropped) }
        if let onPutBack {
            switch state.putBack {
            case nil: EmptyView()
            case .offered:
                Button(state.imageDropped ? Self.textTitle : Self.title, systemImage: "arrow.uturn.backward", action: onPutBack)
                    .buttonStyle(.bordered)
                    #if os(iOS)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    #endif
                    .accessibilityHint(state.imageDropped
                        ? "Puts the text into the message box. Does not send it."
                        : "Puts the text and its image into the message box. Does not send them.")
            case .draftInTheWay: note(Self.waiting)
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary)
    }
}
