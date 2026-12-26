import Foundation
@testable import RemiKit

extension MachineStore {
    /// A picture can be asked for now.
    func terminalIsReady(machineID: String, sessionID: String) -> Bool {
        if case .ready = terminalRoute(sessionKey(machineID: machineID, sessionID: sessionID)) { return true }
        return false
    }

    /// The reason that no picture can be asked for, also one that only has to be waited out.
    func terminalReason(machineID: String, sessionID: String) -> TerminalReason? {
        switch terminalRoute(sessionKey(machineID: machineID, sessionID: sessionID)) {
        case .ready: nil
        case .waiting(let reason), .blocked(let reason): reason
        }
    }
}
