import SwiftUI

public struct RemiStatusBadge: View {
    private let status: RemiSessionStatus

    public init(status: RemiSessionStatus) { self.status = status }

    public var body: some View {
        HStack(spacing: RemiTheme.Spacing.xxs) {
            Circle().fill(dot).frame(width: RemiTheme.Size.statusDot, height: RemiTheme.Size.statusDot)
            Text(label).font(RemiTheme.Typography.metadata.weight(.semibold))
        }
        .foregroundStyle(tint)
        .padding(.horizontal, RemiTheme.Spacing.xs)
        .padding(.vertical, RemiTheme.Spacing.xxs)
        .background(background, in: Capsule())
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
    }

    private var label: LocalizedStringKey {
        switch status {
        case .needsYou: "Needs you"
        case .working: "Working"
        case .idle: "Idle"
        case .connecting: "Connecting"
        // A session whose process is not running (stored, finished): not a connection problem.
        case .offline: "Finished"
        }
    }

    private var tint: Color { status == .needsYou ? RemiTheme.Color.attentionInk : .secondary }

    /// Working has its own green dot; the text stays neutral so the badge is quiet.
    private var dot: Color { status == .working ? RemiTheme.Color.accentText : tint }

    private var background: Color {
        switch status {
        case .needsYou: RemiTheme.Color.attention
        case .working: RemiTheme.Color.activityWash
        default: RemiTheme.Color.surface
        }
    }
}

/// The state of a session as a dot, for a row that is too small for the badge.
public struct RemiStatusDot: View {
    private let status: RemiSessionStatus
    private let size: CGFloat

    public init(status: RemiSessionStatus, size: CGFloat = RemiTheme.Size.statusDot) {
        self.status = status
        self.size = size
    }

    public var body: some View {
        Circle()
            .fill(color)
            // Lime alone cannot be seen on a light page.
            .overlay { if status == .needsYou { Circle().strokeBorder(RemiTheme.Color.accentText, lineWidth: 1) } }
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }

    private var color: Color {
        switch status {
        case .needsYou: RemiTheme.Color.attention
        case .working: RemiTheme.Color.accentText
        case .connecting: RemiTheme.Color.caution
        case .idle: .secondary
        case .offline: .secondary.opacity(0.4)
        }
    }
}

/// How many questions wait, in a row of sessions.
public struct RemiQuestionCountBadge: View {
    private let count: Int

    public init(count: Int) { self.count = count }

    public var body: some View {
        Label("\(count)", systemImage: "questionmark.bubble.fill")
            .font(.caption.weight(.bold))
            .foregroundStyle(RemiTheme.Color.attentionInk)
            .padding(.horizontal, RemiTheme.Spacing.xs)
            .padding(.vertical, RemiTheme.Spacing.xxxs)
            .background(RemiTheme.Color.attention, in: Capsule())
    }
}
