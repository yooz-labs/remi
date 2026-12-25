import Foundation
import Observation
import RemiKit
import SwiftUI

// Session-list profile filter chip and shared reconciliation state (#1789, ADR 0051 A6, A14).
// Filters session lists only, never the Inbox, notifications or menu bar counts.

/// Pure layout decisions for `RemiProfileFilterChip`, testable without iOS Dynamic Type scaling.
public enum RemiProfileFilterChipLayout {
    public static func labelText(title: String, isAccessibilitySize: Bool) -> String {
        isAccessibilitySize ? "Profile: \(title)" : title
    }

    public static func minimumControlHeight(isAccessibilitySize: Bool, isPhoneOrPad: Bool) -> CGFloat {
        (isPhoneOrPad || isAccessibilitySize) ? RemiTheme.Size.minimumTapTarget : 30
    }

    public static func clearTargetSize(isAccessibilitySize: Bool, isPhoneOrPad: Bool) -> CGFloat {
        (isPhoneOrPad || isAccessibilitySize) ? RemiTheme.Size.minimumTapTarget : 28
    }
}

/// Shared profile-filter selection and gone-profile notice for session lists and Boards (#1789).
/// Reconciles against the eligible option keys so metadata changes never leave a stuck active filter.
@MainActor
@Observable
public final class RemiProfileFilterState {
    public var selection: RemiProfileFilterKey?
    public private(set) var rememberedOption: RemiProfileFilterOption?
    public private(set) var goneNotice: String?

    public init() {}

    public func binding(options: [RemiProfileFilterOption]) -> Binding<RemiProfileFilterKey?> {
        Binding(
            get: { self.selection },
            set: { newValue in
                self.select(newValue, options: options)
            }
        )
    }

    public func select(_ key: RemiProfileFilterKey?, options: [RemiProfileFilterOption]) {
        selection = key
        if let key {
            rememberedOption = options.first { $0.key == key }
            goneNotice = nil
        } else {
            rememberedOption = nil
        }
    }

    /// Reconciles `selection` against the current eligible `options`.
    /// When `machines` is provided, only ends the filter with a gone notice once the selected
    /// machine's present connection is connected and has delivered its complete session list
    /// (`hasCurrentSessionList == true`), never at a greeting before the replacement census arrives.
    @discardableResult
    public func reconcile(
        options: [RemiProfileFilterOption],
        machines: [RemiMachineSummary]? = nil,
        machineKey: String? = nil
    ) -> Bool {
        guard let selection else { return false }
        if let machineKey, selection.machineID != machineKey {
            self.selection = nil
            rememberedOption = nil
            return true
        }
        if options.contains(where: { $0.key == selection }) { return false }
        if let machines {
            guard let machine = machines.first(where: { $0.id == selection.machineID }) else {
                self.selection = nil
                rememberedOption = nil
                return true
            }
            guard machine.reachability == .connected && machine.hasCurrentSessionList else {
                return false
            }
        }
        let result = RemiProfileFilter.reconcile(
            selection: selection,
            remembered: rememberedOption,
            options: options
        )
        guard result.selection != selection else { return false }
        self.selection = result.selection
        rememberedOption = nil
        if let notice = result.goneNotice { goneNotice = notice }
        return true
    }

    public func dismissGoneNotice() {
        goneNotice = nil
    }

    public func reset() {
        selection = nil
        rememberedOption = nil
        goneNotice = nil
    }
}

/// Session-list profile filter chip (ADR 0051 A6, A14): hidden while no machine in view shares a
/// non-default profile; neutral fill (never lime); clear is a separate VoiceOver element;
/// 44x44 pt hit targets on iPhone and iPad.
public struct RemiProfileFilterChip: View {
    private let options: [RemiProfileFilterOption]
    @Binding private var selection: RemiProfileFilterKey?
    private let goneNotice: String?
    private let onDismissGoneNotice: (() -> Void)?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.remiProfileTouchTargetFloor) private var isPhoneOrPad
    #if os(macOS)
    @State private var showingPopover = false
    #endif

    public init(
        options: [RemiProfileFilterOption],
        selection: Binding<RemiProfileFilterKey?>,
        goneNotice: String? = nil,
        onDismissGoneNotice: (() -> Void)? = nil
    ) {
        self.options = options
        _selection = selection
        self.goneNotice = goneNotice
        self.onDismissGoneNotice = onDismissGoneNotice
    }

    private var selectedOption: RemiProfileFilterOption? {
        guard let selection else { return nil }
        return options.first { $0.key == selection }
    }

    public var body: some View {
        if !options.isEmpty || goneNotice != nil {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                if !options.isEmpty {
                    HStack(spacing: RemiTheme.Spacing.xxs) {
                        menuControl
                        if selectedOption != nil {
                            clearButton
                        }
                    }
                }
                if let goneNotice {
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        Text(verbatim: goneNotice)
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                            .fixedSize(horizontal: false, vertical: true)
                        if let onDismissGoneNotice {
                            Button(action: onDismissGoneNotice) {
                                Image(systemName: "xmark")
                                    .font(.caption)
                                    .foregroundStyle(RemiTheme.Color.answerDetail)
                                    .frame(
                                        minWidth: isPhoneOrPad ? RemiTheme.Size.minimumTapTarget : 24,
                                        minHeight: isPhoneOrPad ? RemiTheme.Size.minimumTapTarget : 24
                                    )
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Dismiss notice")
                        }
                    }
                }
            }
        }
    }

    private var menuAccessibilityLabel: String {
        RemiProfileFilter.accessibilityLabel(selected: selectedOption)
    }

    @ViewBuilder private var menuControl: some View {
        #if os(macOS)
        Button {
            showingPopover.toggle()
        } label: {
            chipLabel
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: menuAccessibilityLabel))
        .popover(isPresented: $showingPopover, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                popoverOption(title: "All profiles", selected: selection == nil) {
                    selection = nil
                    showingPopover = false
                }
                Divider()
                ForEach(options) { option in
                    popoverOption(title: option.disambiguatedTitle, selected: selection == option.key) {
                        selection = option.key
                        showingPopover = false
                    }
                }
            }
            .padding(RemiTheme.Spacing.s)
            .frame(minWidth: 180)
        }
        #else
        Menu {
            Button {
                selection = nil
            } label: {
                if selection == nil {
                    Label("All profiles", systemImage: "checkmark")
                } else {
                    Text("All profiles")
                }
            }
            Divider()
            ForEach(options) { option in
                Button {
                    selection = option.key
                } label: {
                    if selection == option.key {
                        Label(option.disambiguatedTitle, systemImage: "checkmark")
                    } else {
                        Text(verbatim: option.disambiguatedTitle)
                    }
                }
            }
        } label: {
            chipLabel
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: menuAccessibilityLabel))
        #endif
    }

    #if os(macOS)
    private func popoverOption(title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: RemiTheme.Spacing.xs) {
                Image(systemName: "checkmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(RemiTheme.Color.accentText)
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
                Text(verbatim: title)
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, RemiTheme.Spacing.xs)
            .padding(.vertical, RemiTheme.Spacing.xxs)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
    #endif

    @ViewBuilder private var chipLabel: some View {
        let isSelected = selectedOption != nil
        let title = selectedOption?.disambiguatedTitle ?? "All profiles"
        let displayTitle = RemiProfileFilterChipLayout.labelText(
            title: title,
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize
        )
        let minHeight = RemiProfileFilterChipLayout.minimumControlHeight(
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize,
            isPhoneOrPad: isPhoneOrPad
        )
        let shape = RoundedRectangle(
            cornerRadius: dynamicTypeSize.isAccessibilitySize ? RemiTheme.Radius.control : minHeight / 2,
            style: .continuous
        )
        HStack(spacing: RemiTheme.Spacing.xxs) {
            Image(systemName: "person.crop.rectangle.stack")
                .font(.footnote)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .accessibilityHidden(true)
            Text(verbatim: displayTitle)
                .font(.subheadline.weight(isSelected ? .semibold : .regular))
                .foregroundStyle(.primary)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                .fixedSize(horizontal: false, vertical: true)
            Image(systemName: "chevron.up.chevron.down")
                .font(.caption2)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, RemiTheme.Spacing.s)
        .padding(.vertical, RemiTheme.Spacing.xxs + 1)
        .frame(minWidth: isPhoneOrPad ? RemiTheme.Size.minimumTapTarget : nil, minHeight: minHeight)
        .background(RemiTheme.Color.surface, in: shape)
        .overlay {
            if isSelected || contrast == .increased {
                shape.stroke(RemiTheme.Color.answerEdge(contrast), lineWidth: 1.5)
            }
        }
        .clipShape(shape)
        .contentShape(shape)
    }

    private var clearButton: some View {
        let target = RemiProfileFilterChipLayout.clearTargetSize(
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize,
            isPhoneOrPad: isPhoneOrPad
        )
        return Button {
            selection = nil
        } label: {
            Image(systemName: "xmark.circle.fill")
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .frame(minWidth: target, minHeight: target)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear profile filter")
    }
}
