import AppKit
import RemiKit
import RemiUI
import SwiftUI

struct MacThisMacSettingsView: View {
    let store: MachineStore
    let discovery: MacThisMacDiscovery
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let responder = discovery.responder
        let route = store.localHubConfigRoute(responder)

        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                MacThisMacCard(store: store, discovery: discovery)
                MacThisMacStatus(store: store, discovery: discovery)
                Divider()
                if route != nil {
                    MacHubRegistryEditor(
                        state: store.localHubConfig(responder), fingerprint: store.publicIdentity.fingerprint,
                        refresh: { store.refreshLocalHubConfig(discovery.responder) },
                        edit: { change, revision in
                            store.editLocalHubConfig(change, revision: revision, responder: discovery.responder)
                        }
                    )
                } else if let responder, case .saved(_, .connected, .hub) = store.localHubMatch(responder) {
                    Text("Settings are unavailable on this connection. Update the hub on this Mac if needed.")
                } else {
                    Text("Connect to an approved hub on this Mac to read its settings.")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(24)
        }
        .onChange(of: route, initial: true) { _, _ in store.selectLocalHubConfig(discovery.responder) }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await discovery.scan()
            guard !Task.isCancelled else { return }
            store.refreshLocalHubConfig(discovery.responder)
        }
        .onDisappear { store.selectLocalHubConfig(nil) }
    }
}

struct MacThisMacStatus: View {
    let store: MachineStore
    let discovery: MacThisMacDiscovery

    var body: some View {
        let state = MacThisMacStatusText(store: store, discovery: discovery)
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: state.hub)
            Text(verbatim: state.keepAwake)
        }
        .font(.callout)
        .foregroundStyle(.secondary)
    }
}

@MainActor
struct MacThisMacStatusText {
    let hub: String
    let keepAwake: String

    init(store: MachineStore?, discovery: MacThisMacDiscovery?) {
        let responder = discovery?.responder
        let match = responder.flatMap { store?.localHubMatch($0) } ?? .unsaved
        let hubState = RemiThisMacPresentation.hubState(responder, match: match, scanned: discovery?.hasScanned == true)
        hub = "This Mac: \(hubState)"
        let state = store?.localHubLevel1(responder) ?? .unknown
        keepAwake = "Keep awake: \(RemiThisMacPresentation.keepAwakeState(state))"
    }
}

private struct MacHubRegistryEditor: View {
    let snapshot: HubConfigSnapshot?
    let notice: LocalHubConfigState.Notice?
    let busy: Bool
    let fingerprint: String
    let refresh: () -> Void
    let edit: (HubConfigChange, String) -> Void

    @State private var search = ""
    @State private var copied = false

    init(state: LocalHubConfigState, fingerprint: String, refresh: @escaping () -> Void,
         edit: @escaping (HubConfigChange, String) -> Void) {
        self.init(snapshot: state.snapshot, notice: state.notice, busy: state.isBusy, fingerprint: fingerprint,
            refresh: refresh, edit: edit)
    }

    init(snapshot: HubConfigSnapshot?, notice: LocalHubConfigState.Notice? = nil, busy: Bool = false,
         fingerprint: String, refresh: @escaping () -> Void, edit: @escaping (HubConfigChange, String) -> Void) {
        self.snapshot = snapshot
        self.notice = notice
        self.busy = busy
        self.fingerprint = fingerprint
        self.refresh = refresh
        self.edit = edit
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Hub settings").font(.title2).accessibilityAddTraits(.isHeader)
                Spacer()
                if busy { ProgressView().controlSize(.small).accessibilityLabel("Contacting the hub") }
                Button("Refresh", systemImage: "arrow.clockwise", action: refresh).disabled(busy)
            }
            if let notice, notice.key == nil || snapshot == nil {
                MacHubSettingsNotice(text: RemiHubSettingsPresentation.noticeText(notice))
            }
            if let snapshot {
                registry(snapshot)
            }
        }
    }

    private func registry(_ snapshot: HubConfigSnapshot) -> some View {
        let presentation = RemiHubSettingsPresentation(snapshot: snapshot, appFingerprint: fingerprint, search: search)
        return VStack(alignment: .leading, spacing: 14) {
            if let problem = presentation.invalidFile {
                MacHubSettingsNotice(text: problem)
                Text("Fix config.toml in Terminal, then refresh. The hub needs a valid file to start again.")
                Text("Check the file from Terminal with `remi config show`.")
            }
            if let command = presentation.grantCommand {
                Text("This app can read settings. To allow changes, run this command in Terminal, then refresh.")
                HStack {
                    Text(verbatim: command).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    Spacer()
                    Button(copied ? "Copied" : "Copy") {
                        NSPasteboard.general.clearContents()
                        if NSPasteboard.general.setString(command, forType: .string) { copied = true }
                    }
                    .accessibilityLabel(copied ? "Settings grant command copied" : "Copy settings grant command")
                }
            }
            if !snapshot.file.exists && snapshot.file.valid {
                Text("config.toml has not been created. The hub is showing defaults.")
            }
            TextField("Search settings", text: $search, prompt: Text("Search settings or use @modified"))
            if presentation.groups.isEmpty { Text("No matching settings").foregroundStyle(.secondary) }
            if let notice, let key = notice.key,
               !presentation.groups.flatMap(\.rows).contains(where: { $0.id == key }) {
                MacHubSettingsNotice(text: RemiHubSettingsPresentation.noticeText(notice))
            }
            ForEach(presentation.groups) { group in
                VStack(alignment: .leading, spacing: 12) {
                    Text(verbatim: group.title).font(.title3).accessibilityAddTraits(.isHeader)
                    ForEach(group.rows) { row in
                        MacHubSettingRow(row: row, fileValid: snapshot.file.valid, busy: busy,
                            notice: notice?.key == row.id ? notice : nil) { edit($0, snapshot.revision) }
                        Divider()
                    }
                }
            }
            if !presentation.unknownKeys.isEmpty {
                Text("Ignored keys: \(presentation.unknownKeys.joined(separator: ", "))").foregroundStyle(.secondary)
            }
        }
        .id(snapshot.revision)
    }
}

private struct MacHubSettingRow: View {
    let row: RemiHubSettingsPresentation.Row
    let fileValid: Bool
    let busy: Bool
    let notice: LocalHubConfigState.Notice?
    let edit: (HubConfigChange) -> Void
    @State private var toggle: Bool?
    @State private var integer: String?

    private var draft: HubConfigValue? {
        switch row.setting.value {
        case .boolean: return toggle.map(HubConfigValue.boolean)
        case .integer: return integer.flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }.map(HubConfigValue.integer)
        case .unsupported: return nil
        }
    }

    private var valid: Bool { draft.map(row.setting.accepts) ?? (integer == nil) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            RemiHubSettingDetails(row: row, fileValid: fileValid)
            if row.editable {
                controls.disabled(busy)
                if !valid {
                    MacHubSettingsNotice(text: row.integerProblem)
                }
            }
            if let notice { MacHubSettingsNotice(text: RemiHubSettingsPresentation.noticeText(notice)) }
        }
        .padding(.leading, 8)
        .overlay(alignment: .leading) {
            if row.setting.modified, fileValid { Rectangle().fill(.primary).frame(width: 2).accessibilityHidden(true) }
        }
    }

    private var controls: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            switch row.setting.value {
            case .boolean(let current):
                Toggle("New value", isOn: Binding(get: { toggle ?? current }, set: { toggle = $0 }))
                    .accessibilityLabel("New value for \(row.title)")
            case .integer(let current):
                TextField("New value", text: Binding(get: { integer ?? String(current) }, set: { integer = $0 }))
                    .frame(maxWidth: 180)
                    .accessibilityLabel("New value for \(row.title)")
            case .unsupported: EmptyView()
            }
            Button("Save") {
                if let draft { edit(.set(key: row.id, value: draft)) }
            }
            .disabled(!valid || draft == nil || draft == row.setting.value)
            .accessibilityLabel("Save \(row.title)")
            Button("Reset to default") { edit(.reset(key: row.id)) }
                .disabled(!row.setting.setInFile)
                .accessibilityLabel("Reset \(row.title) to default")
        }
    }
}

private struct MacHubSettingsNotice: View {
    let text: String
    var body: some View {
        Label { Text(verbatim: text) } icon: { Image(systemName: "exclamationmark.triangle") }
            .fixedSize(horizontal: false, vertical: true)
            .foregroundStyle(.primary)
    }
}

#if DEBUG
private struct HubSettingsPreview: View {
    let fixture: String
    var withoutGrant = false

    var body: some View {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let url = root.appendingPathComponent("shared/tests/fixtures/protocol/\(fixture).json")
        if let data = previewData(url),
           let response = try? JSONDecoder().decode(HubConfigReadResponse.self, from: data) {
            ScrollView {
                MacHubRegistryEditor(snapshot: response.snapshot, fingerprint: "0123456789abcdef",
                    refresh: {}, edit: { _, _ in })
                    .padding()
            }
            .frame(width: 680, height: 560)
        }
    }

    private func previewData(_ url: URL) -> Data? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        guard withoutGrant, var response = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              var rows = response["settings"] as? [[String: Any]] else { return data }
        response["canWrite"] = false
        for index in rows.indices { rows[index]["writable"] = false }
        response["settings"] = rows
        return try? JSONSerialization.data(withJSONObject: response)
    }
}

#Preview("Hub settings") { HubSettingsPreview(fixture: "config_read_response") }
#Preview("Hub settings without a grant") {
    HubSettingsPreview(fixture: "config_read_response", withoutGrant: true)
}
#Preview("Invalid hub settings") { HubSettingsPreview(fixture: "config_read_response_invalid_file") }
#endif
