import Foundation

/// Per-device preferences for the existing secure push registration fields.
/// Quiet dismissals and host-configured subagent alerts are controlled by the host.
public struct NativeNotificationPreferences: Encodable, Sendable, Equatable {
    #if os(iOS)
    public static let questionsKey = "remi.phone.question-notifications"
    #else
    public static let questionsKey = "remi.mac.question-notifications"
    #endif
    public static let turnCompleteKey = "remi.native.turn-complete-notifications"
    public static let usageWarningKey = "remi.native.usage-warning-notifications"

    public let questions: Bool
    public let turnComplete: Bool
    public let harnessDenied: Bool
    public let turnFailed: Bool
    public let usageWarning: Bool

    public init(questions: Bool = true, turnComplete: Bool = false, usageWarning: Bool = true) {
        self.questions = questions
        self.turnComplete = turnComplete
        harnessDenied = false
        turnFailed = false
        self.usageWarning = usageWarning
    }

    /// Whether any kind that a person can turn on is on, so that the system's permission is worth asking for.
    public var wantsAlerts: Bool { questions || turnComplete || usageWarning }

    public static func read(from defaults: UserDefaults) -> Self {
        Self(questions: defaults.object(forKey: questionsKey) as? Bool ?? true,
             turnComplete: defaults.object(forKey: turnCompleteKey) as? Bool ?? false,
             usageWarning: defaults.object(forKey: usageWarningKey) as? Bool ?? true)
    }
}
