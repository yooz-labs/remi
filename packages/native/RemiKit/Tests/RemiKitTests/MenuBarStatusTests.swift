import RemiKit
import RemiUI
import Testing

struct MenuBarStatusTests {
    @Test(arguments: RemiMenuBarStatus.Base.allCases, LocalHubStatus.Level1.allCases)
    func sentenceAndHoldingMarkMatchTheState(base: RemiMenuBarStatus.Base, level1: LocalHubStatus.Level1) {
        let count = base == .calm ? 0 : 2
        let connected = base == .calm || base == .needsYou
        let status = RemiMenuBarStatus(pendingCount: count, identityAvailable: base != .unavailable,
            anyConnected: connected, level1: level1)
        let sentence: String
        switch base {
        case .unavailable: sentence = "Remi, unavailable"
        case .offline: sentence = "Remi, no machine connected"
        case .calm: sentence = "Remi, nothing needs you"
        case .needsYou: sentence = "Remi, 2 requests need you"
        }
        let mark = connected && level1 == .holding
        #expect(status.base == base)
        #expect(status.count == (base == .needsYou ? count : nil))
        #expect(status.showsHold == mark)
        #expect(status.accessibilityLabel == sentence + (mark ? ", keeping this Mac awake while agents work" : ""))
    }

    @Test func singularAndNegativeCounts() {
        let singular = RemiMenuBarStatus(pendingCount: 1, identityAvailable: true)
        #expect(singular.accessibilityLabel == "Remi, 1 request needs you")
        let negative = RemiMenuBarStatus(pendingCount: -2, identityAvailable: true)
        #expect(negative.pendingCount == 0)
        #expect(negative.count == nil)
    }
}
