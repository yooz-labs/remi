import Foundation

/// This Mac consumes two fields of the hub census. Counts and question content are ignored.
public struct LocalHubStatus: Decodable, Sendable, Equatable {
    public enum Autostart: String, Decodable, Sendable {
        case installed, none
    }

    public let hubVersion: String?
    public let autostart: Autostart?

    private enum CodingKeys: String, CodingKey { case hubVersion, autostart }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        hubVersion = try values.decodeIfPresent(String.self, forKey: .hubVersion)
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
