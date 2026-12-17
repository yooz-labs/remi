import Foundation
import RemiPush

public enum PairedNotificationState: Sendable, Equatable {
    case registering, registered, renewalRequired, disabled, hostSetupRequired, unsupported, failed
    public var title: String {
        switch self {
        case .registering: "Registering notifications"
        case .registered: "Notifications registered"
        case .renewalRequired: "Continue notifications?"
        case .disabled: "Notifications disabled"
        case .hostSetupRequired: "Host notification setup needed"
        case .unsupported: "Update the host for notifications"
        case .failed: "Notification registration failed"
        }
    }

    /// What the person can do about this state, or nil when nothing is needed.
    public var guidance: String? {
        switch self {
        case .hostSetupRequired: "Run remi serve --relay with REMI_PUSH_SECRET on host"
        case .unsupported: "Connect to remi serve (hub port), not a standalone session port"
        case .failed: "The host did not accept this device's push registration. Retry, or reconnect to the machine."
        case .renewalRequired: "The host paused notifications after inactivity. Continue to receive them again."
        case .registering, .registered, .disabled: nil
        }
    }

    /// Whether a Retry or Continue control is useful (the host may now accept it).
    public var offersRetry: Bool {
        switch self {
        case .hostSetupRequired, .failed, .renewalRequired: true
        case .registering, .registered, .disabled, .unsupported: false
        }
    }

    /// Maps a `secure_push_register_response`, from either the active relay socket
    /// or the one-shot direct bootstrap. `hub-relay.ts` answers `UNSUPPORTED` when
    /// `remi serve --relay` has no secure push sender (no `REMI_PUSH_SECRET`), which
    /// is a host setup step, not an outdated host.
    static func pushRegistration(success: Bool, error: String?) -> PairedNotificationState {
        if success { return .registered }
        switch error {
        case "RENEWAL_REQUIRED": return .renewalRequired
        case "UNSUPPORTED": return .hostSetupRequired
        default: return .failed
        }
    }
}

/// When the automatic refresh may register a host again.
/// `.hostSetupRequired` and `.unsupported` do not retry within the same authenticated
/// admission (`MachineStore.notificationAdmissionEpoch`): only a new admission (any
/// reconnect, including one inside the same connection), a token or preference
/// change (`resetAll`) or an explicit Retry (`reset`) tries again. `.failed` waits one minute, doubling up to
/// fifteen; `.registered` renews every fifteen minutes. `.renewalRequired` and
/// `.registering` never retry automatically.
struct PairedNotificationRetryPolicy {
    static let renewalInterval: TimeInterval = 15 * 60
    static let firstFailureDelay: TimeInterval = 60
    static let maximumFailureDelay: TimeInterval = 15 * 60

    private struct Attempt {
        var at: Date
        var admission: Int?
        var failures: Int
    }
    private var attempts: [String: Attempt] = [:]

    func shouldAttempt(host: String, state: PairedNotificationState?, admission: Int?, now: Date) -> Bool {
        if state == .renewalRequired || state == .registering { return false }
        guard let last = attempts[host] else { return true }
        let wait: TimeInterval
        switch state {
        case .hostSetupRequired, .unsupported:
            return last.admission != admission
        case .registered:
            wait = Self.renewalInterval
        case .failed:
            let doublings = Double(max(0, min(last.failures - 1, 10)))
            wait = min(Self.firstFailureDelay * pow(2, doublings), Self.maximumFailureDelay)
        default:
            wait = Self.firstFailureDelay
        }
        return now.timeIntervalSince(last.at) >= wait
    }

    mutating func record(host: String, state: PairedNotificationState?, admission: Int?, now: Date) {
        let failures = state == .failed ? (attempts[host]?.failures ?? 0) + 1 : 0
        attempts[host] = Attempt(at: now, admission: admission, failures: failures)
    }

    mutating func reset(host: String) { attempts[host] = nil }
    mutating func resetAll() { attempts.removeAll() }
}

/// One bounded encrypted registration, sharing room ownership with foreground/action channels.
enum PairedNotificationRegistration {
    static func register(pin: RelayMachinePin, identity: ClientIdentity, pushStore: RemiPushStore,
                         token: String, environment: String, renewExpired: Bool,
                         pushPreferences: NativeNotificationPreferences,
                         validate: @escaping @Sendable () throws -> Void,
                         ownedSession: URLSession? = nil) async throws -> RelayPushResponse {
        let room = RelayCrypto.room(try RelayCrypto.unb64(pin.machinePublicKey))
        guard let lease = RelayChannelBroker.shared.claim(key: RelayChannelBroker.key(device: identity.publicKeyRaw, room: room)) else {
            throw RelayFailure.state
        }
        await lease.retired.value
        let deadline = ContinuousClock.now.advanced(by: .seconds(18))
        var connection: RemiConnection?
        do {
            try validate()
            guard let url = pin.clientURL, let recipient = try pushStore.recipient(createIfMissing: true) else {
                throw RemiPushError.unavailable
            }
            let guardedIdentity = identity.restrictingSignatures(validate)
            let channel = RemiConnection(configuration: .init(url: url, clientVersion: "native-notifications",
                clientId: UUID().uuidString.lowercased(), relayPin: pin), identity: guardedIdentity,
                readyHandler: validate, stateHandler: { _ in }, eventHandler: { _ in })
            connection = channel
            try await channel.configureOneShot()
            #if DEBUG
            if let ownedSession { try await channel.useOwnedTestSession(ownedSession) }
            #endif
            try validate()
            await channel.start()
            try await channel.waitForRelayReady(until: deadline)
            try validate()
            var request = RelayPushRequest(type: "secure_push_register_request", id: UUID().uuidString.lowercased(),
                timestamp: Date().ISO8601Format(), token: token, environment: environment,
                pushPublicKey: RelayCrypto.b64(recipient.publicKey), keyVersion: recipient.keyVersion)
            request.renewExpired = renewExpired
            request.pushPrefs = pushPreferences
            let result = try await channel.exchange(request, id: request.id,
                expected: .push(type: "secure_push_register_response", keyVersion: recipient.keyVersion),
                until: deadline, validate: {
                    try validate()
                    guard try pushStore.recipient() == recipient else { throw RemiPushError.changed }
                })
            try validate()
            guard case .push(let response) = result else { throw RelayFailure.malformed }
            await channel.stop()
            RelayChannelBroker.shared.release(lease)
            return response
        } catch {
            await connection?.stop()
            RelayChannelBroker.shared.release(lease)
            throw error
        }
    }
}
