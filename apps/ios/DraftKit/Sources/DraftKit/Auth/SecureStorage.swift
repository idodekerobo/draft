import Foundation
import Security
import Supabase

/// Keeps the sign-in in the Keychain, on this phone only and apart for each environment.
public struct SecureStorage: AuthLocalStorage {
    private let service: String
    public init(service: String) { self.service = service }

    private func query(_ key: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key]
    }

    public func store(key: String, value: Data) throws {
        let fields: [String: Any] = [kSecValueData as String: value, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(query(key) as CFDictionary, fields as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(query(key).merging(fields) { $1 } as CFDictionary, nil) }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    public func retrieve(key: String) throws -> Data? {
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query(key).merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &found)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
        return found as? Data
    }

    public func remove(key: String) throws { SecItemDelete(query(key) as CFDictionary) }

    /// Removes everything saved for this environment, also when the server cannot be reached.
    @discardableResult public func clear() -> Bool {
        let status = SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
