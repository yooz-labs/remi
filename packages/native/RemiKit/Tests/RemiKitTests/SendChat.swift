@testable import RemiKit

extension MachineStore {
    /// One tap on Send with this text, whatever the message box holds, up to its first result.
    @discardableResult
    func sendChat(machineID: String, sessionId: String, content: String, claudeSessionId: String? = nil) async -> Bool {
        let draft = drafts[sessionKey(machineID: machineID, sessionID: sessionId)]
        guard let intent = draft.beginSend(content) else { return false }
        let taken = await send(intent, claudeSessionId: claudeSessionId)
        draft.endSend(intent, taken: taken)
        return taken
    }
}
