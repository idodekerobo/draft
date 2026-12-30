import Foundation

/// These belong to the person, not to a workspace.
extension WorkspaceAPI {
    private struct PushSettingsBody: Decodable { let settings: [String: Bool] }
    private struct Device: Encodable { let token: String; let appId: String; let environment: String }

    private static func categories(_ settings: [String: Bool]) -> [PushCategory: Bool] {
        Dictionary(uniqueKeysWithValues: settings.compactMap { key, value in PushCategory(rawValue: key).map { ($0, value) } })
    }

    public func pushSettings() async throws -> [PushCategory: Bool] {
        Self.categories((try await client.get("/me/push-settings") as PushSettingsBody).settings)
    }

    public func savePush(_ category: PushCategory, _ isOn: Bool) async throws {
        let _: PushSettingsBody = try await client.call("PATCH", "/me/push-settings", body: [category.rawValue: isOn])
    }

    public func registerDevice(token: String, appId: String, isSandbox: Bool) async throws {
        try await client.run("POST", "/me/devices", body: Device(token: token, appId: appId, environment: isSandbox ? "sandbox" : "production"))
    }
}
