#if os(macOS)
import Security
import Testing

struct KeychainStaysSilentTests {
    @Test func thisProcessNeverShowsAKeychainDialog() {
        var allowed: DarwinBoolean = true
        #expect(SecKeychainGetUserInteractionAllowed(&allowed) == errSecSuccess)
        #expect(!allowed.boolValue)
    }
}
#endif
