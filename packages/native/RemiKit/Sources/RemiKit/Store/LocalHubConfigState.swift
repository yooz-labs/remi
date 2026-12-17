import Foundation

/// A settings read or edit belongs to one matched hub and one direct socket.
public struct LocalHubConfigRoute: Equatable, Sendable {
    let endpoint: MachineEndpoint
    let generation: UUID
    let epoch: UUID
    let lifetime: UUID
    let key: Data
}

public struct LocalHubConfigState: Equatable, Sendable {
    public struct Notice: Equatable, Sendable {
        public let key: String?
        public let message: String
    }

    enum Work: Equatable, Sendable {
        case read
        case write(change: HubConfigChange, revision: String, dryRun: Bool)
    }

    struct Pending: Equatable, Sendable {
        let id: String
        let work: Work
    }

    var route: LocalHubConfigRoute?
    var pending: Pending?
    public internal(set) var snapshot: HubConfigSnapshot?
    public internal(set) var notice: Notice?
    public var isBusy: Bool { pending != nil }

    mutating func select(_ route: LocalHubConfigRoute?) {
        guard self.route != route else { return }
        self = LocalHubConfigState(route: route)
    }

    mutating func begin(_ work: Work) -> Pending {
        let request = Pending(id: UUID().uuidString.lowercased(), work: work)
        pending = request
        return request
    }

    mutating func take(_ id: String, on route: LocalHubConfigRoute) -> Work? {
        guard self.route == route, let pending, pending.id == id else { return nil }
        self.pending = nil
        return pending.work
    }

    func permits(_ change: HubConfigChange, revision: String) -> Bool {
        guard let snapshot, snapshot.revision == revision, snapshot.file.valid, snapshot.canWrite,
              let row = snapshot.settings.first(where: { $0.key == change.key }),
              row.writable, row.supportsEditing else { return false }
        switch change {
        case .set(_, let value): return row.accepts(value)
        case .reset: return row.setInFile
        }
    }

    static func notice(_ problem: HubConfigProblem?, key: String?, fallback: String) -> Notice {
        let message = problem.map { String($0.message.unicodeScalars.prefix(400)) }
        return .init(key: key, message: message.flatMap { $0.isEmpty ? nil : $0 } ?? fallback)
    }
}
