import RemiKit
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

public struct RemiSessionActionMenu: View {
    let actions: SessionActionPresentation?
    let start: (SessionActionKind) -> Void

    public init(actions: SessionActionPresentation?, start: @escaping (SessionActionKind) -> Void) {
        self.actions = actions
        self.start = start
    }

    public var body: some View {
        if let actions {
            if actions.compact {
                Button(actions.compacting ? "Compacting…" : "Compact now", systemImage: "arrow.down.right.and.arrow.up.left") { start(.compact) }
                    .disabled(actions.compacting)
            }
            if actions.brief {
                Button("Handoff brief", systemImage: "doc.text") { start(.brief) }
            }
            if actions.compact || actions.brief,
               let url = URL(string: "https://docs.yooz.live/tools/remi/guides/profiles#compact-and-handoff") {
                Link("Help", destination: url)
            }
        }
    }
}

public struct RemiSessionContextLabel: View {
    let report: SessionContextUsage?

    public init(_ report: SessionContextUsage?) { self.report = report }

    public var body: some View {
        if let report {
            VStack(alignment: .leading, spacing: 2) {
                Text("Context used")
                Text("\(report.usedTokens.formatted()) of \(report.windowTokens.formatted()) tokens")
                Text("Reported \(report.date, style: .relative) ago")
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
        }
    }
}

public struct RemiSessionActionSheet: View {
    let sheet: SessionActionSheet
    let close: () -> Void
    let copy: (String) -> Void

    public init(sheet: SessionActionSheet, close: @escaping () -> Void, copy: @escaping (String) -> Void) {
        self.sheet = sheet
        self.close = close
        self.copy = copy
    }

    public var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                Text(verbatim: sheet.title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                if let status = sheet.status { Text(verbatim: status) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(20)
            if let text = sheet.text {
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Text(verbatim: text)
                            .textSelection(.enabled)
                        if !sheet.omissions.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Omissions").font(.headline)
                                ForEach(sheet.omissions, id: \.self) { omission in
                                    Text(verbatim: omission.label)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
                }
                Divider()
            }
            HStack {
                if let text = sheet.text { Button("Copy") { copy(text) } }
                Spacer()
                Button("Close", action: close).keyboardShortcut(.cancelAction)
            }
            .padding(20)
        }
        #if os(macOS)
        .frame(minWidth: 360, idealWidth: 500, minHeight: 220, idealHeight: 420)
        #endif
    }
}

private struct SessionActionSheetModifier: ViewModifier {
    let store: MachineStore?
    let machineID: String
    let sessionID: String
    let conversation: String

    func body(content: Content) -> some View {
        let actions = store?.sessionActions(machineID: machineID, sessionID: sessionID)
        content
            .sheet(isPresented: Binding(get: { actions?.sheet != nil }, set: { if !$0 { dismiss() } })) {
                if let sheet = store?.sessionActions(machineID: machineID, sessionID: sessionID).sheet {
                    RemiSessionActionSheet(sheet: sheet, close: dismiss) { text in
                        #if os(macOS)
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(text, forType: .string)
                        #else
                        UIPasteboard.general.string = text
                        #endif
                    }
                }
            }
            .onChange(of: actions?.notice) { _, notice in
                if let notice { AccessibilityNotification.Announcement(notice).post() }
            }
            .onDisappear(perform: dismiss)
            .onChange(of: conversation) { _, _ in dismiss() }
            .onChange(of: MachineSessionKey(machineID: machineID, sessionID: sessionID)) { previous, _ in
                store?.dismissSessionActions(machineID: previous.machineID, sessionID: previous.sessionID)
            }
    }

    private func dismiss() { store?.dismissSessionActions(machineID: machineID, sessionID: sessionID) }
}

public extension View {
    func remiSessionActionSheet(store: MachineStore?, machineID: String, sessionID: String, conversation: String) -> some View {
        modifier(SessionActionSheetModifier(store: store, machineID: machineID, sessionID: sessionID, conversation: conversation))
    }
}
