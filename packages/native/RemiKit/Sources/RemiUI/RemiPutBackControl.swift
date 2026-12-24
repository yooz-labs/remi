import RemiKit
import SwiftUI

/// The one action of a refused message that its row keeps, because the draft had changed by then. It
/// fills the empty message box and sends nothing.
struct RemiPutBackControl: View {
    let state: RemiOutgoingState
    let onPutBack: (() -> Void)?

    nonisolated static let title = "Put back in the message box"
    nonisolated static let waiting = "Empty the message box to put this message back."

    var body: some View {
        if let canPutBack = state.canPutBack, let onPutBack {
            if canPutBack {
                Button(Self.title, systemImage: "arrow.uturn.backward", action: onPutBack)
                    .buttonStyle(.bordered)
                    #if os(iOS)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    #endif
                    .accessibilityHint("Puts the text and its image into the message box. Does not send them.")
            } else {
                Text(Self.waiting)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
