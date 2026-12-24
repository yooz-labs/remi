import RemiKit
import SwiftUI

extension SessionDraft {
    /// For the text field that edits it.
    var binding: Binding<String> { Binding(get: { self.text }, set: { self.text = $0 }) }
}

/// Follows every draft without drawing anything, so that storing them never redraws the window that
/// they are typed in.
public struct RemiDraftObserver: View {
    private let drafts: SessionDrafts
    private let onChange: () -> Void

    public init(_ drafts: SessionDrafts, onChange: @escaping () -> Void) {
        self.drafts = drafts
        self.onChange = onChange
    }

    public var body: some View {
        Color.clear.frame(width: 0, height: 0).onChange(of: drafts.changes) { _, _ in onChange() }
    }
}
