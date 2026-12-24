import RemiUI
import SwiftUI

struct FirstRunScreen: View {
    let onAddMachine: () -> Void

    init(onAddMachine: @escaping () -> Void = {}) {
        self.onAddMachine = onAddMachine
    }

    var body: some View {
        ContentUnavailableView {
            Label {
                Text("Your agents, wherever you are")
            } icon: {
                Image(systemName: "bubble.left.and.exclamationmark.bubble.right").accessibilityHidden(true)
            }
        } description: {
            Text("Add a machine to see its sessions and answer the moments that need you.")
        } actions: {
            Button("Add a machine", systemImage: "desktopcomputer.and.arrow.down", action: onAddMachine)
            .buttonStyle(.glassProminent)
            .tint(RemiTheme.Color.accentFill)
            .controlSize(.large)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, RemiTheme.Spacing.xl)
    }
}
