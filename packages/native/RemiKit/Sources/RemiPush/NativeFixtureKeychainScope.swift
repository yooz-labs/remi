#if os(macOS) && DEBUG
import Foundation
import Security

/// A fixture is selected only by the explicit launch argument. Its complete
/// configuration and effective entitlements are checked before opening storage.
public struct NativeFixtureKeychainScope: Sendable {
    public struct Item: Sendable {
        public let service: String
        public let account: String
        public let accessGroup: String
    }
    public let identity: Item
    public let image: Item
    public let push: Item
    public let identifier: String

    /// The future image recovery store can use this exact data-protection query.
    package func readImage(operations: NativeKeychainOperations) throws -> Data? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: image.service, kSecAttrAccount as String: image.account,
            kSecAttrAccessGroup as String: image.accessGroup, kSecUseDataProtectionKeychain as String: true]
        var result: CFTypeRef?
        let status = operations.copyMatching(NativeKeychainReadContext.readQuery(query) as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw RemiPushError.unavailable }
        return data
    }

    private static let argument = "--remi-debug-fixture-keychain"
    public static var requested: Bool { ProcessInfo.processInfo.arguments.contains(argument) }

    public static func selected() throws -> Self? {
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains(argument) else { return nil }
        guard let task = SecTaskCreateFromSelf(nil) else { throw RemiPushError.unavailable }
        func entitlement(_ name: String) -> CFTypeRef? {
            SecTaskCopyValueForEntitlement(task, name as CFString, nil)
        }
        guard let groups = entitlement("keychain-access-groups") as? [String],
              entitlement("com.apple.security.app-sandbox") as? Bool == true else {
            throw RemiPushError.unavailable
        }
        let bundle = Bundle.main
        guard bundle.bundleURL.pathExtension == "app" else { throw RemiPushError.unavailable }
        let appGroupsValue = entitlement("com.apple.security.application-groups")
        guard appGroupsValue == nil || appGroupsValue is [String] else { throw RemiPushError.unavailable }
        let appGroups = appGroupsValue as? [String] ?? []
        return try validate(arguments: arguments, bundleID: bundle.bundleIdentifier,
            identifier: bundle.object(forInfoDictionaryKey: "RemiFixtureIdentifier") as? String,
            identityGroup: bundle.object(forInfoDictionaryKey: "RemiFixtureIdentityGroup") as? String,
            imageGroup: bundle.object(forInfoDictionaryKey: "RemiFixtureImageGroup") as? String,
            pushGroup: bundle.object(forInfoDictionaryKey: "RemiFixturePushGroup") as? String,
            entitledGroups: groups, applicationGroups: appGroups)
    }

    package static func validate(arguments: [String], bundleID: String?, identifier: String?,
                                 identityGroup: String?, imageGroup: String?, pushGroup: String?,
                                 entitledGroups: [String], applicationGroups: [String] = []) throws -> Self {
        guard arguments.filter({ $0 == argument }).count == 1,
              let identifier, let uuid = UUID(uuidString: identifier),
              identifier == uuid.uuidString.lowercased(),
              bundleID == "live.yooz.remi.fixture.\(identifier)",
              let identityGroup, let imageGroup, let pushGroup else { throw RemiPushError.unavailable }
        let suffix = ".live.yooz.remi.fixture.\(identifier)"
        guard let dot = identityGroup.firstIndex(of: ".") else { throw RemiPushError.unavailable }
        let prefix = String(identityGroup[..<dot])
        guard !prefix.isEmpty, prefix.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) }),
              identityGroup == prefix + suffix + ".identity",
              imageGroup == prefix + suffix + ".image",
              pushGroup == prefix + suffix + ".push",
              Set([identityGroup, imageGroup, pushGroup]).isSubset(of: Set(entitledGroups)),
              applicationGroups.allSatisfy({ $0.hasPrefix(prefix + suffix + ".") }),
              entitledGroups.allSatisfy({ $0.hasPrefix(prefix + suffix) &&
                  ($0 == prefix + suffix || $0.hasPrefix(prefix + suffix + ".")) }) else {
            throw RemiPushError.unavailable
        }
        let service = "live.yooz.remi.fixture.\(identifier)"
        return Self(identity: Item(service: service + ".identity", account: "identity", accessGroup: identityGroup),
                    image: Item(service: service + ".image", account: "image", accessGroup: imageGroup),
                    push: Item(service: service + ".push", account: "push", accessGroup: pushGroup),
                    identifier: identifier)
    }
}
#endif
