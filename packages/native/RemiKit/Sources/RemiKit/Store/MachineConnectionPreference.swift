import Darwin
import Foundation

/// User policy limits the routes a profile may attempt; it conveys no trust.
public enum MachineConnectionPreference: String, Codable, CaseIterable, Sendable, Identifiable {
    case automatic, localOnly, tailscaleOnly, relayOnly

    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .automatic: "Automatic"
        case .localOnly: "Local only"
        case .tailscaleOnly: "Tailscale only"
        case .relayOnly: "Relay only"
        }
    }

    public var guidance: String {
        switch self {
        case .automatic: "Try Local, Tailscale, then an enrolled Relay."
        case .localOnly: "Use Local only. Other layers will not be tried."
        case .tailscaleOnly: "Use Tailscale only. Keep Tailscale connected on both devices."
        case .relayOnly: "Use Relay only. This device must already be paired over Relay."
        }
    }

    public func permits(_ endpoint: MachineEndpoint) -> Bool {
        switch self {
        case .automatic: true
        case .localOnly: endpoint.connectionLayer == .local
        case .tailscaleOnly: endpoint.connectionLayer == .tailscale
        case .relayOnly: endpoint.connectionLayer == .relay
        }
    }

    public func orderedRoutes(_ routes: [MachineEndpoint]) -> [MachineEndpoint] {
        routes.enumerated().filter { permits($0.element) }.sorted {
            if $0.element.connectionLayer != $1.element.connectionLayer {
                return $0.element.connectionLayer.rawValue < $1.element.connectionLayer.rawValue
            }
            return $0.offset < $1.offset
        }.map(\.element)
    }
}

public enum MachineConnectionLayer: Int, Sendable, Comparable {
    case local, tailscale, relay
    public static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
    public var title: String {
        switch self {
        case .local: "Local"
        case .tailscale: "Tailscale"
        case .relay: "Relay"
        }
    }
}

extension MachineEndpoint {
    /// Routing classification is only a scheduling hint. Every route still
    /// needs its authenticated machine key; the address never grants access.
    public var connectionLayer: MachineConnectionLayer {
        if relayPin != nil { return .relay }
        return Self.isTailscaleHost(host) ? .tailscale : .local
    }

    public var isTailscaleOrLoopbackDirect: Bool {
        relayPin == nil && Self.isTailscaleOrLoopbackHost(host)
    }

    public static func isTailscaleOrLoopbackHost(_ host: String) -> Bool {
        isTailscaleHost(host) || isLoopbackHost(host)
    }

    private static func isTailscaleHost(_ host: String) -> Bool {
        let address = normalizedAddress(host).trimmingCharacters(in: CharacterSet(charactersIn: "."))
        if address == "ts.net" || address.hasSuffix(".ts.net") { return true }
        guard let bytes = addressBytes(address) else { return false }
        if bytes.count == 4 { return bytes[0] == 100 && (64...127).contains(bytes[1]) }
        return bytes.prefix(6) == Data([0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0])
    }

    private static func isLoopbackHost(_ host: String) -> Bool {
        let address = normalizedAddress(host)
        if address == "localhost" { return true }
        guard let bytes = addressBytes(address) else { return false }
        if bytes.count == 4 { return bytes[0] == 127 }
        return bytes == Data(repeating: 0, count: 15) + Data([1])
    }

    private static func normalizedAddress(_ host: String) -> String {
        let address = host.first == "[" && host.last == "]" ? String(host.dropFirst().dropLast()) : host
        // Zone identifiers apply only to IPv6 literals.
        if address.contains(":"), let zone = address.firstIndex(of: "%") {
            return address[..<zone].lowercased()
        }
        return address.lowercased()
    }

    /// Decode mapped IPv6 addresses as IPv4 so both address families use the same range checks.
    private static func addressBytes(_ address: String) -> Data? {
        var ipv4 = in_addr(), ipv6 = in6_addr()
        if inet_pton(AF_INET, address, &ipv4) == 1 {
            return withUnsafeBytes(of: ipv4) { Data($0) }
        }
        guard inet_pton(AF_INET6, address, &ipv6) == 1 else { return nil }
        let bytes = withUnsafeBytes(of: ipv6) { Data($0) }
        if bytes.prefix(12) == Data(repeating: 0, count: 10) + Data([255, 255]) {
            return Data(bytes.suffix(4))
        }
        return bytes
    }
}
