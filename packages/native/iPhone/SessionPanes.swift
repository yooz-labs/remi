import RemiKit
import RemiUI
import SwiftUI

/// What a session screen needs for its terminal and for downloading a file (#1639).
@MainActor struct SessionPanes {
    var terminal = RemiSessionTerminal.none
    /// Why no file can be downloaded; nil when one can.
    var filesBlock: String? = "Not available."
    var download: FileDownloadFlow?
    var tick: () -> Void = {}
    var beginDownload: (String) -> MachineStore.PaneStart = { _ in .blocked("Not available.") }
    var cancelDownload: () -> Void = {}
    var discardDownload: () -> Void = {}
}

/// Download by path. Leaving the pane cancels a running download and discards its bytes.
struct FilesPane: View {
    let panes: SessionPanes
    @State private var startIssue: String?

    var body: some View {
        Group {
            if let reason = panes.filesBlock {
                ContentUnavailableView("Files not available", systemImage: "arrow.down.doc", description: Text(reason))
            } else {
                RemiFileDownloadView(
                    flow: panes.download,
                    startIssue: startIssue,
                    onStart: { path in
                        switch panes.beginDownload(path) {
                        case .started: startIssue = nil
                        case .blocked(let reason): startIssue = reason
                        case .invalidPath(let issue): startIssue = issue.text
                        }
                    },
                    onCancel: panes.cancelDownload,
                    onDiscard: panes.discardDownload)
            }
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                panes.tick()
            }
        }
        .onDisappear { panes.discardDownload() }
    }
}
