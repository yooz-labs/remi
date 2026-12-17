import Foundation
import RemiKit

public struct RemiMenuBarStatus: Equatable, Sendable {
    public enum Base: CaseIterable, Sendable { case unavailable, offline, calm, needsYou }

    public let pendingCount: Int
    public let base: Base
    public let showsHold: Bool

    public init(pendingCount: Int, identityAvailable: Bool, anyConnected: Bool = true,
                level1: LocalHubStatus.Level1 = .unknown) {
        self.pendingCount = max(0, pendingCount)
        if !identityAvailable { base = .unavailable }
        else if !anyConnected { base = .offline }
        else if pendingCount > 0 { base = .needsYou }
        else { base = .calm }
        showsHold = (base == .calm || base == .needsYou) && level1 == .holding
    }

    public var needsYou: Bool { base == .needsYou }
    public var count: Int? { needsYou ? pendingCount : nil }

    public var accessibilityLabel: String {
        let status: String
        switch base {
        case .unavailable: status = "Remi, unavailable"
        case .offline: status = "Remi, no machine connected"
        case .calm: status = "Remi, nothing needs you"
        case .needsYou: status = pendingCount == 1 ? "Remi, 1 request needs you" : "Remi, \(pendingCount) requests need you"
        }
        return showsHold ? "\(status), keeping this Mac awake while agents work" : status
    }
}
