import Foundation

/// A discovery hint from GET /auth-info. The WebSocket handshake establishes identity separately.
public struct LocalHubResponder: Sendable, Equatable {
    public let port: Int
    public let authRequired: Bool
    public let fingerprint: String?

    public init(port: Int, authRequired: Bool, fingerprint: String?) {
        self.port = port
        self.authRequired = authRequired
        self.fingerprint = fingerprint
    }

    public var canAdd: Bool {
        guard authRequired, let fingerprint else { return false }
        return fingerprint.utf8.count == 16 && fingerprint.utf8.allSatisfy {
            (48...57).contains($0) || (97...102).contains($0)
        }
    }

    var endpoint: MachineEndpoint {
        MachineEndpoint(host: "127.0.0.1", port: port, expectedFingerprint: fingerprint)
    }
}

public enum LocalHubProbe {
    public static let productionPorts = 18765...18784
    public static let developmentPorts = 18790...18799
    public static var ports: ClosedRange<Int> {
        #if DEBUG
        developmentPorts
        #else
        productionPorts
        #endif
    }

    public static func scan() async -> LocalHubResponder? {
        await scan(ports: Array(ports))
    }

    static func scan(ports: [Int]) async -> LocalHubResponder? {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 1
        configuration.timeoutIntervalForResource = 1
        configuration.urlCredentialStorage = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.connectionProxyDictionary = [
            "HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0,
            "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0
        ]
        let session = URLSession(configuration: configuration, delegate: ProbeDelegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        return await withTaskGroup(of: LocalHubResponder?.self) { group in
            for port in ports {
                group.addTask { await probe(port, using: session) }
            }
            var first: LocalHubResponder?
            for await found in group {
                if let found, found.port < (first?.port ?? Int.max) {
                    first = found
                }
            }
            return Task.isCancelled ? nil : first
        }
    }

    private static func probe(_ port: Int, using session: URLSession) async -> LocalHubResponder? {
        guard let url = URL(string: "http://127.0.0.1:\(port)/auth-info") else { return nil }
        do {
            let (bytes, response) = try await session.bytes(from: url)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            var body = Data()
            for try await byte in bytes {
                guard body.count < 1024 else { return nil }
                body.append(byte)
            }
            let info = try JSONDecoder().decode(AuthInfo.self, from: body)
            return LocalHubResponder(port: port, authRequired: info.authRequired, fingerprint: info.fingerprint)
        } catch {
            return nil
        }
    }

    private struct AuthInfo: Decodable {
        let authRequired: Bool
        let fingerprint: String?
    }

    private final class ProbeDelegate: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}
