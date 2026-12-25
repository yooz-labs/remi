import Foundation
import RemiKit
import SwiftUI

// Profile detail, read-only settings and rules, and session links (#1789, ADR 0051 A2, A3).
// One detail view and host shared across iPhone push, iPad split pane and Mac sheet.

/// Read-only settings and agent rules of one profile. Zero editable controls (ADR 0051 Q1, A3).
public struct RemiProfileSettingsView: View {
    private let presentation: RemiProfileSettingsPresentation
    @State private var allowExpanded = true
    @State private var askExpanded = true
    @State private var denyExpanded = true

    public init(_ presentation: RemiProfileSettingsPresentation) {
        self.presentation = presentation
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                Text("Settings").font(.headline).accessibilityAddTraits(.isHeader)
                field("Default agent", value: presentation.defaultHarness)
                if !presentation.harnesses.isEmpty {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                        Text("Agents").font(.caption).foregroundStyle(RemiTheme.Color.answerDetail)
                        ForEach(presentation.harnesses) { item in
                            Text(verbatim: item.expectation.map { "\(item.agent): \($0)" } ?? item.agent)
                                .font(.callout)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                if presentation.arguments.isEmpty {
                    field("Arguments", value: "None")
                } else {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                        Text("Arguments").font(.caption).foregroundStyle(RemiTheme.Color.answerDetail)
                        Text(verbatim: presentation.arguments.joined(separator: " "))
                            .font(.system(.callout, design: .monospaced))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                field("Environment", value: presentation.environmentText)
                field("Folders", value: presentation.foldersText)
                field("Machine default", value: presentation.machineDefaultText)
                field("Visibility", value: presentation.visibilityText)
                field("Devices", value: presentation.selectabilityText)
            }

            if presentation.claudeRules != nil || presentation.claudeRulesError != nil {
                Divider()
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    Text("Claude Code rules").font(.headline).accessibilityAddTraits(.isHeader)
                    if let error = presentation.claudeRulesError {
                        Label {
                            Text(verbatim: error).foregroundStyle(.primary)
                        } icon: {
                            Image(systemName: "exclamationmark.triangle")
                                .foregroundStyle(RemiTheme.Color.caution)
                        }
                        .font(.callout)
                        .fixedSize(horizontal: false, vertical: true)
                    } else if let claude = presentation.claudeRules {
                        if claude.isEmpty {
                            Text("None").font(.callout).foregroundStyle(RemiTheme.Color.answerDetail)
                        } else {
                            ruleGroup("Allow", rules: claude.allow, expanded: $allowExpanded)
                            ruleGroup("Ask", rules: claude.ask, expanded: $askExpanded)
                            ruleGroup("Deny", rules: claude.deny, expanded: $denyExpanded)
                            if !claude.hookCounts.isEmpty {
                                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                                    Text("Hooks").font(.caption).foregroundStyle(RemiTheme.Color.answerDetail)
                                    ForEach(claude.hookCounts) { item in
                                        Text(verbatim: "\(item.event): \(item.count)")
                                            .font(.callout.monospacedDigit())
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if presentation.codexRules != nil || presentation.codexRulesError != nil {
                Divider()
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    Text("Codex rules").font(.headline).accessibilityAddTraits(.isHeader)
                    if let error = presentation.codexRulesError {
                        Label {
                            Text(verbatim: error).foregroundStyle(.primary)
                        } icon: {
                            Image(systemName: "exclamationmark.triangle")
                                .foregroundStyle(RemiTheme.Color.caution)
                        }
                        .font(.callout)
                        .fixedSize(horizontal: false, vertical: true)
                    } else if let codex = presentation.codexRules {
                        if codex.isEmpty {
                            Text("None").font(.callout).foregroundStyle(RemiTheme.Color.answerDetail)
                        } else {
                            if let policy = codex.approvalPolicy { field("Approval policy", value: policy) }
                            if let sandbox = codex.sandboxMode { field("Sandbox mode", value: sandbox) }
                            if let provider = codex.modelProvider { field("Model provider", value: provider) }
                        }
                    }
                }
            }

            if let truncated = presentation.rulesTruncatedNote {
                Text(verbatim: truncated)
                    .font(.footnote)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let note = presentation.rulesNote {
                Text(verbatim: note)
                    .font(.footnote)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func field(_ label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            Text(verbatim: label).font(.caption).foregroundStyle(RemiTheme.Color.answerDetail)
            Text(verbatim: value).font(.callout).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func ruleGroup(_ title: String, rules: [String], expanded: Binding<Bool>) -> some View {
        if !rules.isEmpty {
            DisclosureGroup(isExpanded: expanded) {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    ForEach(Array(rules.enumerated()), id: \.offset) { _, rule in
                        Text(verbatim: rule)
                            .font(.system(.footnote, design: .monospaced))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.top, RemiTheme.Spacing.xxs)
            } label: {
                Text(verbatim: "\(title) (\(rules.count))")
                    .font(.callout.weight(.medium))
            }
        }
    }
}

/// Shared host for `RemiProfileDetailView` across iPhone push, iPad split pane and Mac sheet (#1789).
struct RemiProfileDetailHost: View {
    @Bindable var model: RemiProfileManagerModel
    let profileID: String
    let sessions: [RemiSessionSummary]
    let onOpenSession: ((RemiSessionSummary) -> Void)?

    var body: some View {
        if let entry = model.entry(for: profileID) {
            RemiProfileDetailView(
                model: model,
                entry: entry,
                sessions: sessions,
                onOpenSession: onOpenSession
            )
            .onAppear { model.openDetail(for: profileID) }
        } else {
            ContentUnavailableView(
                "Profile unavailable",
                systemImage: "person.crop.rectangle.stack",
                description: Text("This profile is no longer listed on \(model.machineName).")
            )
        }
    }
}

/// Profile detail: sign-in with inline Check, login commands, sessions on the profile (up to 5),
/// read-only settings and rules, and Manage actions (#1789).
public struct RemiProfileDetailView: View {
    @Bindable private var model: RemiProfileManagerModel
    @Environment(\.remiProfileTouchTargetFloor) private var enforceTouchTarget
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.remiProfileUsageLargePreview) private var largeUsagePreview
    private let entry: ProfileStatusEntry
    private let sessions: [RemiSessionSummary]
    private let onOpenSession: ((RemiSessionSummary) -> Void)?
    private let previewSettings: RemiProfileSettingsPresentation?
    private let previewLoginSteps: [ProfileGuideStep]?
    private let previewNow: Date?
    private let previewIsCurrent: Bool?

    public init(
        model: RemiProfileManagerModel,
        entry: ProfileStatusEntry,
        sessions: [RemiSessionSummary] = [],
        onOpenSession: ((RemiSessionSummary) -> Void)? = nil
    ) {
        self.model = model
        self.entry = entry
        self.sessions = sessions
        self.onOpenSession = onOpenSession
        previewSettings = nil
        previewLoginSteps = nil
        previewNow = nil
        previewIsCurrent = nil
    }

    init(
        model: RemiProfileManagerModel,
        entry: ProfileStatusEntry,
        sessions: [RemiSessionSummary] = [],
        onOpenSession: ((RemiSessionSummary) -> Void)? = nil,
        settings: RemiProfileSettingsPresentation? = nil,
        loginSteps: [ProfileGuideStep]? = nil,
        now: Date? = nil,
        isCurrent: Bool? = nil
    ) {
        self.model = model
        self.entry = entry
        self.sessions = sessions
        self.onOpenSession = onOpenSession
        previewSettings = settings
        previewLoginSteps = loginSteps
        previewNow = now
        previewIsCurrent = isCurrent
    }

    private var now: Date { previewNow ?? Date() }
    private var isBuiltInDefault: Bool { entry.id == AccountProfileID.builtInDefault }
    private var isCurrent: Bool { previewIsCurrent ?? model.isCurrent(entry.id) }
    private var row: RemiProfileRowPresentation {
        RemiProfileRowPresentation(
            entry: entry,
            machineName: model.machineName,
            now: now,
            checking: model.isChecking(entry.id),
            isCurrent: isCurrent
        )
    }

    private var settingsPresentation: RemiProfileSettingsPresentation? {
        if let previewSettings { return previewSettings }
        guard let raw = model.knownSettings(for: entry.id) else { return nil }
        return RemiProfileSettingsPresentation(settings: raw, machineName: model.machineName)
    }

    private var loginSteps: [ProfileGuideStep] {
        previewLoginSteps ?? model.loginGuidesByProfile[entry.id] ?? []
    }

    private var sessionList: RemiProfileSessionListPresentation {
        RemiProfileSessionListPresentation(sessions: sessions, profileID: entry.id)
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                header
                signInSection
                Divider()
                sessionsSection
                if !isBuiltInDefault {
                    Divider()
                    settingsSection
                    if !model.isOffline, model.capability == .supported {
                        Divider()
                        manageSection
                    }
                }
            }
            .padding(RemiTheme.Spacing.m)
            #if os(macOS)
            .frame(maxWidth: remiMacProfileUsageWidth, alignment: .leading)
            #else
            .frame(maxWidth: RemiTheme.Size.readableContentWidth, alignment: .leading)
            #endif
        }
    }

    private var header: some View {
        let store = model.store
        let machineID = model.machineID
        let supportsUsage = store.supportsProfileUsage(machineID: machineID)
        let usage = store.lastKnownProfileUsage(machineID: machineID).first { $0.id == entry.id }
        return VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            if let usage {
                RemiProfileUsageClock(store: store, machineID: machineID, profiles: [usage],
                                      fixedNow: previewNow) { usageNow in
                    RemiProfileUsageSection(store: store, machineID: machineID, row: usage, now: usageNow) {
                        profileTitle
                    }
                    .id(usage.id)
                }
            } else {
                profileTitle
            }
            // Show an id only in the profile detail when it differs from the name.
            if let idLine = row.idLine {
                Text(verbatim: idLine)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(RemiTheme.Color.answerDetail)
            }
            if supportsUsage, usage == nil || !model.isOffline {
                RemiProfileUsageConnectionNote(store: store, machineID: machineID)
            }
        }
    }

    private var profileTitle: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
            Text(verbatim: row.label)
                .font(largeUsagePreview ? .system(size: 32, weight: .semibold) : .title2.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if model.isOffline {
                Text("Offline")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(RemiTheme.Color.answerDetail)
            }
        }
    }

    /// Side by side, and one below the other at the accessibility text sizes, where words would break.
    private func line(spacing: CGFloat) -> AnyLayout {
        typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: RemiTheme.Spacing.xs))
            : AnyLayout(HStackLayout(alignment: .center, spacing: spacing))
    }

    private var signInSection: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            // Design point (d): "Check" stands beside "Sign-in", not under it.
            let layout = line(spacing: RemiTheme.Spacing.s)
            layout {
                Text("Sign-in").font(.headline).accessibilityAddTraits(.isHeader)
                if !typeSize.isAccessibilitySize { Spacer(minLength: RemiTheme.Spacing.xs) }
                if !isBuiltInDefault, model.capability == .supported {
                    checkControl
                }
            }

            if isBuiltInDefault {
                Text(verbatim: RemiProfileRowPresentation.builtInNote)
                    .font(.callout)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                if entry.harnesses.isEmpty {
                    Text(verbatim: RemiProfileRowPresentation.changedDuringCheckNote)
                        .font(.callout)
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    ForEach(row.agents) { agent in
                        RemiProfileAgentLine(agent, prominent: true)
                    }
                }

                if model.isChecking(entry.id) {
                    Text("A check can take up to two minutes. You can leave this screen.")
                        .font(.footnote)
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                        .fixedSize(horizontal: false, vertical: true)
                } else if let note = model.checkNotesByProfile[entry.id] {
                    checkNoteView(note)
                }

                if row.agents.contains(where: { $0.kind.needsAction }), !loginSteps.isEmpty {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                        ForEach(Array(loginSteps.enumerated()), id: \.offset) { _, step in
                            RemiProfileCommandStep(step)
                        }
                    }
                    .padding(.top, RemiTheme.Spacing.xxs)
                }
            }
        }
    }

    private var checkControl: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            if model.isChecking(entry.id) {
                ProgressView().controlSize(.small)
            }
            Button(model.isChecking(entry.id) ? "Checking…" : "Check") {
                model.check(profileID: entry.id)
            }
            .buttonStyle(.bordered)
            .disabled(!model.canCheck(entry.id))
            .frame(
                minWidth: enforceTouchTarget ? RemiTheme.Size.minimumTapTarget : nil,
                minHeight: enforceTouchTarget ? RemiTheme.Size.minimumTapTarget : nil
            )
            .controlSize(enforceTouchTarget ? .regular : .small)
            .contentShape(.rect)
        }
    }

    @ViewBuilder private func checkNoteView(_ note: RemiProfileManagerModel.CheckNote) -> some View {
        switch note {
        case .earlierResult(let checkedDate):
            let age = RemiProfileAge.since(checkedDate, now: now)?.spoken
            Text(verbatim: age.map { "Checked \($0). Wait a moment before checking again." }
                 ?? "Checked recently. Wait a moment before checking again.")
                .font(.footnote)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .fixedSize(horizontal: false, vertical: true)
        case .failed(let message):
            Label {
                Text(verbatim: message).foregroundStyle(.primary)
            } icon: {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(RemiTheme.Color.caution)
            }
            .font(.footnote)
            .fixedSize(horizontal: false, vertical: true)
        case .removed:
            Text("This profile is no longer listed on \(model.machineName).")
                .font(.footnote)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var sessionsSection: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Text(verbatim: entry.selectable
                 ? "Devices can start sessions in this profile."
                 : RemiProfileRowPresentation.notSelectableNote)
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)

            if sessionList.visible.isEmpty {
                Text("No sessions on this profile")
                    .font(.footnote)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
            } else {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    Text("Sessions")
                        .font(.caption)
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                    ForEach(sessionList.visible) { session in
                        sessionRow(session)
                    }
                    if let more = sessionList.overflowText {
                        Text(verbatim: more)
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                    }
                }
            }
        }
    }

    @ViewBuilder private func sessionRow(_ session: RemiSessionSummary) -> some View {
        let title = RemiSessionTitle.short(name: session.name, machineName: session.machineName)
        if let onOpenSession {
            Button {
                onOpenSession(session)
            } label: {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    Text(verbatim: title)
                        .font(.callout)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: RemiTheme.Spacing.xs)
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
                .frame(maxWidth: .infinity, minHeight: enforceTouchTarget ? RemiTheme.Size.minimumTapTarget : 28, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: "Open session \(title)"))
        } else {
            Text(verbatim: title)
                .font(.callout)
                .foregroundStyle(.primary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder private var settingsSection: some View {
        if let settings = settingsPresentation {
            RemiProfileSettingsView(settings)
        } else if model.loadingSettings.contains(entry.id) {
            HStack(spacing: RemiTheme.Spacing.xs) {
                ProgressView().controlSize(.small)
                Text("Loading settings…").font(.callout).foregroundStyle(RemiTheme.Color.answerDetail)
            }
            .accessibilityElement(children: .combine)
        } else if let error = model.settingsErrors[entry.id] {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                Text("Settings").font(.headline).accessibilityAddTraits(.isHeader)
                Label {
                    Text(verbatim: error).foregroundStyle(.primary)
                } icon: {
                    Image(systemName: "exclamationmark.triangle")
                        .foregroundStyle(RemiTheme.Color.caution)
                }
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
                Button("Try again") { model.loadSettings(profileID: entry.id, force: true) }
                    .buttonStyle(.bordered)
                    #if os(iOS)
                    .frame(minWidth: RemiTheme.Size.minimumTapTarget, minHeight: RemiTheme.Size.minimumTapTarget)
                    #endif
                    .contentShape(.rect)
            }
        } else if model.isOffline {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                Text("Settings").font(.headline).accessibilityAddTraits(.isHeader)
                Text("Connect to \(model.machineName) to view settings.")
                    .font(.callout)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
            }
        }
    }

    private var manageSection: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Text("Manage").font(.headline).accessibilityAddTraits(.isHeader)
            let layout = line(spacing: RemiTheme.Spacing.m)
            layout {
                manageButton("Sign in") {
                    model.activeGuide = .signIn(id: entry.id, label: entry.label)
                }
                manageButton("Rename") {
                    model.activeGuide = .rename(id: entry.id, label: entry.label)
                }
                manageButton("Remove", destructive: true) {
                    model.activeGuide = .remove(id: entry.id, label: entry.label)
                }
            }
        }
    }

    private func manageButton(_ title: String, destructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button(role: destructive ? .destructive : nil, action: action) {
            Text(title)
                .foregroundStyle(destructive ? RemiTheme.Color.failure : RemiTheme.Color.accentText)
                .frame(
                    minWidth: enforceTouchTarget ? RemiTheme.Size.minimumTapTarget : nil,
                    minHeight: enforceTouchTarget ? RemiTheme.Size.minimumTapTarget : nil
                )
                .padding(.vertical, enforceTouchTarget ? 0 : RemiTheme.Spacing.xxs)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}
