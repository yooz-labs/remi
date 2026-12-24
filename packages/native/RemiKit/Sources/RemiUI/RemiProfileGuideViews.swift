import Foundation
import Observation
import RemiKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

// The profile guides (#1789, ADR 0051 A4): a short form, then the commands the machine wrote for it, each
// with Copy. The app shows the commands and runs none; the person runs them at the machine's terminal.

// MARK: - Copy

/// Where Copy puts a command. The app's own is the system pasteboard; a test passes another.
public struct RemiCommandPasteboard: Sendable {
    private let write: @MainActor @Sendable (String) -> Void

    public init(write: @escaping @MainActor @Sendable (String) -> Void) { self.write = write }

    @MainActor public func copy(_ text: String) { write(text) }

    public static let system = RemiCommandPasteboard { text in
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }
}

extension EnvironmentValues {
    @Entry public var remiCommandPasteboard = RemiCommandPasteboard.system
}

public enum RemiProfileDocs {
    /// The guide page on the docs site. Its section on picking a profile is `AccountProfileCopy.guideURL`.
    public static let guideURL = URL(string: "https://docs.yooz.live/tools/remi/guides/profiles")!
    public static let guideTitle = "Profiles guide"
}

/// One step of a guide: its sentence and, when it has one, the command in a monospaced block with Copy
/// (and Share on iPhone and iPad). A command is never cut and scrolls sideways when it is long.
public struct RemiProfileCommandStep: View {
    private let number: Int?
    private let step: ProfileGuideStep
    @Environment(\.remiCommandPasteboard) private var pasteboard
    @State private var copied = false

    public init(_ step: ProfileGuideStep, number: Int? = nil) {
        self.step = step
        self.number = number
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Text(verbatim: number.map { "\($0). \(step.shownText)" } ?? step.shownText)
                .fixedSize(horizontal: false, vertical: true)
            if let command = step.shownCommand {
                ScrollView(.horizontal) {
                    Text(verbatim: command)
                        .font(.system(.callout, design: .monospaced))
                        .textSelection(.enabled)
                        .fixedSize()
                        .padding(RemiTheme.Spacing.xs)
                }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .background(RemiTheme.Color.surface, in: .rect(cornerRadius: RemiTheme.Radius.compact))
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: "Command, \(command)"))
                actions
            }
        }
    }

    @ViewBuilder private var actions: some View {
        if let text = step.copyText {
            HStack(spacing: RemiTheme.Spacing.m) {
                Button(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc") {
                    pasteboard.copy(text)
                    copied = true
                }
                .accessibilityLabel(copied ? "Command copied" : "Copy command")
                #if os(iOS)
                ShareLink(item: text) { Label("Share", systemImage: "square.and.arrow.up") }
                #endif
            }
            .buttonStyle(.borderless)
            .frame(minHeight: RemiTheme.Size.minimumTapTarget)
        } else {
            Text("This command holds characters that would not paste as shown. Type it at the machine.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - Guide model

/// One guide from its form to its commands and "Check now" (ADR 0051 A4, "Add, Rename, Remove and sign-in
/// guides"). The commands go to this model only; nothing keeps them.
@MainActor
@Observable
public final class RemiProfileGuideModel {
    /// The harnesses the host's `profile_guide_request` (`action: "add"`) accepts today.
    static let profileGuideHarnesses = ["claude", "codex"]

    public enum Kind: Sendable, Equatable, Identifiable {
        case add
        case signIn(id: String, label: String)
        case rename(id: String, label: String)
        case remove(id: String, label: String)
        case list

        public var id: String {
            switch self {
            case .add: "add"
            case .signIn(let id, _): "signIn:\(id)"
            case .rename(let id, _): "rename:\(id)"
            case .remove(let id, _): "remove:\(id)"
            case .list: "list"
            }
        }
    }

    public enum Phase: Sendable, Equatable {
        case form
        case sending
        /// The machine refused the values; the form keeps them.
        case refused(String)
        case failed(String)
        case steps([ProfileGuideStep])
    }

    public enum Found: Sendable, Equatable {
        case checking
        case ready(String)
        case partly(String)
        case notFound(String)
        case failed(String)
    }

    public let kind: Kind
    public let machineID: String
    public let machineName: String
    public var label = ""
    public var id = "" { didSet { if id != suggestedID { idEdited = true } } }
    public private(set) var idEdited = false
    public var harnesses: Set<String> = []
    public var expects: ProfileExpectation = .subscription
    public var directory = ""
    public var newLabel = ""
    public private(set) var phase: Phase
    public private(set) var found: Found?
    @ObservationIgnored private let store: MachineStore
    @ObservationIgnored private var requestID: String?
    @ObservationIgnored private var checkID: String?

    /// The agents a profile can be added for. The machine's list when it names them, else both.
    public let offeredHarnesses: [String]

    public init(store: MachineStore, machineID: String, kind: Kind) {
        self.store = store
        self.machineID = machineID
        self.kind = kind
        let machine = store.machine(withIdentifier: machineID)
        machineName = HubText.oneLine(machine?.displayName ?? "this machine", limit: 80)
        let supported = Set(Self.profileGuideHarnesses)
        let known = (machine?.harnesses ?? []).filter { supported.contains($0) }
        offeredHarnesses = known.isEmpty ? Self.profileGuideHarnesses : known
        harnesses = [offeredHarnesses[0]]
        if case .rename(_, let label) = kind { newLabel = label }
        phase = Self.hasForm(kind) ? .form : .sending
    }

    /// Preview / render initializer with fixed steps or phase.
    init(
        store: MachineStore,
        machineID: String,
        kind: Kind,
        phase: Phase,
        found: Found? = nil
    ) {
        self.store = store
        self.machineID = machineID
        self.kind = kind
        let machine = store.machine(withIdentifier: machineID)
        machineName = HubText.oneLine(machine?.displayName ?? "Studio", limit: 80)
        offeredHarnesses = Self.profileGuideHarnesses
        harnesses = [offeredHarnesses[0]]
        if case .rename(_, let label) = kind { newLabel = label }
        self.phase = phase
        self.found = found
    }

    public var title: String {
        switch kind {
        case .add: "Add a profile"
        case .signIn: "Sign in"
        case .rename: "Rename profile"
        case .remove: "Remove profile"
        case .list: "List profiles"
        }
    }

    public var hasForm: Bool { Self.hasForm(kind) }
    private static func hasForm(_ kind: Kind) -> Bool {
        switch kind {
        case .add, .rename, .remove: true
        case .signIn, .list: false
        }
    }

    /// An id from the label: lowercase letters, digits and hyphens, up to 32 characters, as the machine
    /// accepts them. Editable; the machine has the last word.
    public static func suggestedID(for label: String) -> String {
        var result = ""
        for scalar in label.lowercased().unicodeScalars {
            if ("a"..."z").contains(scalar) || ("0"..."9").contains(scalar) {
                result.unicodeScalars.append(scalar)
            } else if !result.isEmpty, !result.hasSuffix("-") {
                result.append("-")
            }
        }
        while result.hasSuffix("-") { result.removeLast() }
        return String(result.prefix(32)).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }

    public var suggestedID: String { Self.suggestedID(for: label) }
    /// The id the form sends: the person's, or the one suggested from the label.
    public var effectiveID: String { idEdited ? id : suggestedID }

    public var isSending: Bool { phase == .sending }

    public var canContinue: Bool {
        guard !isSending else { return false }
        switch kind {
        case .add:
            return !label.trimmingCharacters(in: .whitespaces).isEmpty
                && !effectiveID.isEmpty
                && !harnesses.isEmpty
        case .rename(_, let current):
            let trimmed = newLabel.trimmingCharacters(in: .whitespaces)
            return !trimmed.isEmpty && trimmed != current
        case .remove, .signIn, .list:
            return true
        }
    }

    private var guide: ProfileGuide {
        switch kind {
        case .add:
            let selected = offeredHarnesses.filter(harnesses.contains)
            let trimmed = directory.trimmingCharacters(in: .whitespaces)
            let dir = selected.count == 1 && !trimmed.isEmpty ? trimmed : nil
            return .add(
                id: effectiveID,
                label: label.trimmingCharacters(in: .whitespaces),
                harnesses: selected,
                expects: expects,
                directory: dir
            )
        case .signIn(let id, _): return .login(id: id)
        case .rename(let id, _): return .rename(id: id, label: newLabel.trimmingCharacters(in: .whitespaces))
        case .remove(let id, _): return .remove(id: id)
        case .list: return .list
        }
    }

    /// Asks the machine for the commands. Without a form this runs when the guide opens.
    public func submit() {
        guard phase != .sending || requestID == nil, canContinue || !hasForm else { return }
        phase = .sending
        found = nil
        let gate = AccountProfileReplyGate<ProfileGuideOutcome>()
        guard let ticket = store.requestProfileGuide(machineID: machineID, guide: guide, onResult: gate.deliver) else {
            phase = .failed("Connect to \(machineName) to get its commands.")
            return
        }
        requestID = ticket.requestID
        gate.install { [weak self, id = ticket.requestID] in self?.receive($0, requestID: id) }
    }

    private func receive(_ outcome: ProfileGuideOutcome, requestID answered: String) {
        guard requestID == answered else { return }
        requestID = nil
        switch outcome {
        case .answered(let steps): phase = .steps(steps)
        case .refused(let refusal): phase = .refused(refusal.text)
        case .failed(let failure): phase = .failed(failure.message)
        }
    }

    /// The profile this guide is about, for "Check now".
    private var profileID: String? {
        switch kind {
        case .add: effectiveID
        case .signIn(let id, _), .rename(let id, _), .remove(let id, _): id
        case .list: nil
        }
    }

    public var offersCheckNow: Bool { profileID != nil }

    /// Lists or re-checks the profile on the machine and says whether the steps are done.
    /// Uses `checkProfile` for sign-in (and for an already-listed profile being added) so the hub
    /// re-runs the sign-in probe instead of returning a cached result from before the sign-in.
    public func checkNow() {
        guard let profileID, found != .checking else { return }
        found = .checking
        let alreadyListed = store.lastKnownProfileStatus(machineID: machineID)?.profiles.contains { $0.id == profileID } == true
        let shouldProbe: Bool
        switch kind {
        case .signIn: shouldProbe = true
        case .add: shouldProbe = alreadyListed
        case .rename, .remove, .list: shouldProbe = false
        }
        if shouldProbe {
            let gate = AccountProfileReplyGate<ProfileCheckOutcome>()
            switch store.checkProfile(machineID: machineID, profileID: profileID, onResult: gate.deliver) {
            case .sent(let ticket):
                checkID = ticket.requestID
                gate.install { [weak self, id = ticket.requestID] in
                    self?.receiveProfileCheck($0, requestID: id)
                }
            case .alreadyRunning:
                found = .partly("A check is already running on \(machineName). Wait for it to finish, then check again.")
            case .unavailable:
                found = .failed("Connect to \(machineName) to check.")
            }
            return
        }
        let gate = AccountProfileReplyGate<ProfileStatusOutcome>()
        guard let ticket = store.requestProfileStatus(machineID: machineID, onResult: gate.deliver) else {
            found = .failed("Connect to \(machineName) to check.")
            return
        }
        checkID = ticket.requestID
        gate.install { [weak self, id = ticket.requestID] in self?.receiveCheck($0, requestID: id, profileID: profileID) }
    }

    private func receiveProfileCheck(_ outcome: ProfileCheckOutcome, requestID answered: String) {
        guard checkID == answered else { return }
        checkID = nil
        switch outcome {
        case .refused(let refusal):
            if refusal.known == .unknownProfile {
                found = Self.found(nil, kind: kind, newLabel: newLabel, machineName: machineName)
            } else {
                found = .failed(refusal.text)
            }
        case .failed(let failure):
            found = .failed(failure.message)
        case .answered(let result):
            found = Self.found(result.entry, kind: kind, newLabel: newLabel, machineName: machineName)
        }
    }

    private func receiveCheck(_ outcome: ProfileStatusOutcome, requestID answered: String, profileID: String) {
        guard checkID == answered else { return }
        checkID = nil
        switch outcome {
        case .refused(let refusal): found = .failed(refusal.text)
        case .failed(let failure): found = .failed(failure.message)
        case .answered(let known):
            found = Self.found(
                known.profiles.first { $0.id == profileID },
                kind: kind,
                newLabel: newLabel,
                machineName: machineName
            )
        }
    }

    static func found(_ entry: ProfileStatusEntry?, kind: Kind, newLabel: String, machineName: String) -> Found {
        switch kind {
        case .remove:
            return entry == nil ? .ready("Removed from \(machineName).")
                : .notFound("Still listed on \(machineName). Run the command above, then check again.")
        case .rename:
            guard let entry, entry.label == newLabel.trimmingCharacters(in: .whitespaces) else {
                return .notFound("Not renamed on \(machineName) yet. Run the command above, then check again.")
            }
            return .ready("Renamed to \(entry.shownLabel) on \(machineName).")
        case .add, .signIn, .list:
            guard let entry else {
                return .notFound("Not found on \(machineName) yet. Run the commands above, then check again.")
            }
            if entry.harnesses.contains(where: { $0.signIn != .signedIn }) {
                return .partly("Found, not signed in yet. Run the sign-in command, then check again.")
            }
            if case .add = kind, !entry.selectable {
                return .partly("Found, but devices cannot start sessions in it yet. Run the last command, then check again.")
            }
            return .ready("\(entry.shownLabel) is ready on \(machineName).")
        }
    }
}

// MARK: - Guide sheet

/// The guide as a sheet: over the Profiles list on iPhone and iPad, over Preferences on the Mac.
public struct RemiProfileGuideSheet: View {
    @State private var model: RemiProfileGuideModel
    private let onDone: () -> Void

    public init(store: MachineStore, machineID: String, kind: RemiProfileGuideModel.Kind, onDone: @escaping () -> Void) {
        _model = State(initialValue: RemiProfileGuideModel(store: store, machineID: machineID, kind: kind))
        self.onDone = onDone
    }

    init(model: RemiProfileGuideModel, onDone: @escaping () -> Void) {
        _model = State(initialValue: model)
        self.onDone = onDone
    }

    public var body: some View {
        NavigationStack {
            RemiProfileGuideContent(model: model)
                .navigationTitle(model.title)
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(isFinished ? "Done" : "Cancel", action: onDone)
                    }
                }
        }
        #if os(macOS)
        .frame(minWidth: 460, idealWidth: 520, minHeight: 420, idealHeight: 540)
        #endif
        .onAppear { if !model.hasForm, model.phase == .sending { model.submit() } }
    }

    private var isFinished: Bool { if case .steps = model.phase { true } else { false } }
}

/// The form, the machine's answer and "Check now", in one grouped form.
struct RemiProfileGuideContent: View {
    @Bindable var model: RemiProfileGuideModel

    var body: some View {
        Form {
            if model.hasForm { formSection }
            answerSection
            if case .steps = model.phase, model.offersCheckNow { checkSection }
            Section {
                Link(destination: RemiProfileDocs.guideURL) { Label(RemiProfileDocs.guideTitle, systemImage: "book") }
            }
        }
        .formStyle(.grouped)
    }

    @ViewBuilder private var formSection: some View {
        switch model.kind {
        case .add: addForm
        case .rename(_, let label):
            Section {
                TextField("New label", text: $model.newLabel)
            } footer: {
                Text(verbatim: "The profile is now called \(RemiSessionProfileBadge.oneLine(label)). Use a name such as Work, not an email address.")
            }
            continueButton("Show the commands")
        case .remove(_, let label):
            Section {
                Text(verbatim: "Remove \(RemiSessionProfileBadge.oneLine(label)) from \(model.machineName)?")
                Text("The profile's folder stays on the machine with its sign-in. A session that runs in the profile must end first.")
                    .foregroundStyle(.secondary)
            }
            continueButton("Show the commands")
        case .signIn, .list: EmptyView()
        }
    }

    @ViewBuilder private var addForm: some View {
        Section {
            TextField("Label", text: $model.label)
            TextField("Id", text: Binding(get: { model.effectiveID }, set: { model.id = $0 }))
                .font(.system(.body, design: .monospaced))
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .autocorrectionDisabled()
        } footer: {
            Text("Use a name such as Work, not an email address. The id is lowercase letters, digits and hyphens.")
        }
        Section("Agents") {
            ForEach(model.offeredHarnesses, id: \.self) { agent in
                Toggle(HarnessLabel.name(agent), isOn: Binding(
                    get: { model.harnesses.contains(agent) },
                    set: { on in if on { model.harnesses.insert(agent) } else { model.harnesses.remove(agent) } }
                ))
            }
        }
        Section {
            Picker("Sign-in", selection: $model.expects) {
                Text("Subscription").tag(ProfileExpectation.subscription)
                Text("API key").tag(ProfileExpectation.apiKey)
            }
            if model.harnesses.count == 1 {
                TextField("Existing folder (optional)", text: $model.directory)
                    .font(.system(.body, design: .monospaced))
                    .autocorrectionDisabled()
            }
        } footer: {
            Text("An existing folder is used as it is, for one agent. Leave it empty to let remi make one.")
        }
        continueButton("Show the commands")
    }

    private func continueButton(_ title: String) -> some View {
        Section {
            Button(title) { model.submit() }
                .disabled(!model.canContinue)
        }
    }

    @ViewBuilder private var answerSection: some View {
        switch model.phase {
        case .form: EmptyView()
        case .sending:
            Section {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    ProgressView().controlSize(.small)
                    Text(verbatim: "Asking \(model.machineName) for its commands…")
                }
                .accessibilityElement(children: .combine)
            }
        case .refused(let text), .failed(let text):
            Section {
                Label { Text(verbatim: text) } icon: { Image(systemName: "exclamationmark.triangle") }
                    .fixedSize(horizontal: false, vertical: true)
                if !model.hasForm { Button("Try again") { model.submit() } }
            }
        case .steps(let steps):
            Section {
                ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                    RemiProfileCommandStep(step, number: steps.count > 1 ? index + 1 : nil)
                }
                if case .remove = model.kind {
                    Text("Removing a profile never deletes its folder.").font(.footnote).foregroundStyle(.secondary)
                }
            } header: {
                Text(verbatim: "Run at \(model.machineName)")
            } footer: {
                Text("remi wrote these commands for this machine. This app runs none of them.")
            }
        }
    }

    private var checkSection: some View {
        Section {
            Button("Check now") { model.checkNow() }
                .disabled(model.found == .checking)
            switch model.found {
            case nil: EmptyView()
            case .checking:
                HStack(spacing: RemiTheme.Spacing.xs) {
                    ProgressView().controlSize(.small)
                    Text("Checking…")
                }
                .accessibilityElement(children: .combine)
            case .ready(let text): Label { Text(verbatim: text) } icon: { Image(systemName: "checkmark.circle") }
            case .partly(let text): Label { Text(verbatim: text) } icon: { Image(systemName: "circle.lefthalf.filled") }
            case .notFound(let text): Label { Text(verbatim: text) } icon: { Image(systemName: "questionmark.diamond") }
            case .failed(let text): Label { Text(verbatim: text) } icon: { Image(systemName: "exclamationmark.triangle") }
            }
        }
    }
}
