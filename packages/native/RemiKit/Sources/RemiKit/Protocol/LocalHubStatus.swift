import Foundation

/// This Mac consumes the version, autostart and observed Level 1 state from the hub census.
public struct LocalHubStatus: Decodable, Sendable, Equatable {
    public enum Autostart: String, Decodable, Sendable {
        case installed, none
    }

    public enum Level1: String, Decodable, Sendable, CaseIterable {
        case holding, idle, off, unsupported, unknown
    }

    public struct KeepAwake: Decodable, Equatable, Sendable {
        public let level1: Level1
        public let level1Sessions: Int?

        private enum CodingKeys: String, CodingKey { case level1, level1Sessions }

        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            let observed = (try? values.decode(Level1.self, forKey: .level1)) ?? .unknown
            let count = values.contains(.level1Sessions) ? try values.decode(Int.self, forKey: .level1Sessions) : nil
            let invalid = count.map { $0 < 0 || $0 > 9_007_199_254_740_991 || (observed == .holding && $0 == 0) } ?? false
            level1 = invalid ? .unknown : observed
            level1Sessions = invalid ? nil : count
        }
    }

    public let keepAwake: KeepAwake?
    public let hubVersion: String?
    public let autostart: Autostart?

    private enum CodingKeys: String, CodingKey { case hubVersion, autostart, keepAwake }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        hubVersion = try? values.decode(String.self, forKey: .hubVersion)
        keepAwake = try? values.decode(KeepAwake.self, forKey: .keepAwake)
        autostart = (try? values.decodeIfPresent(Autostart.self, forKey: .autostart)) ?? nil
    }
}

public enum LocalHubMatch: Sendable, Equatable {
    case unsaved
    case changed(machineID: String, savedFingerprint: String)
    case moved(machineID: String, allowsLocalConnection: Bool)
    case saved(machineID: String, status: MachineConnectionStatus, admission: Admission?)

    public enum Admission: Sendable, Equatable {
        case standalone
        case hub(support: HubSupport, facts: LocalHubStatus?)
    }
}
