import Foundation

/// The one environment a build talks to. The addresses always belong together. Only public values go here.
public struct DraftEnvironment: Sendable, Equatable {
    public let name: String
    public let apiURL: URL
    public let webURL: URL
    public let supabaseURL: URL
    public let supabaseKey: String
    public let callbackScheme: String

    public init(name: String, apiURL: URL, webURL: URL, supabaseURL: URL, supabaseKey: String, callbackScheme: String) {
        self.name = name; self.apiURL = apiURL; self.webURL = webURL; self.supabaseURL = supabaseURL
        self.supabaseKey = supabaseKey; self.callbackScheme = callbackScheme
    }

    public var signInCallback: URL { URL(string: "\(callbackScheme)://auth-callback")! }

    /// A room link on this environment's web app, or nil for any other address.
    public func roomId(in link: URL) -> String? {
        guard link.scheme == webURL.scheme, link.host()?.lowercased() == webURL.host()?.lowercased(), link.port == webURL.port else { return nil }
        let parts = link.pathComponents.filter { $0 != "/" }
        guard parts.count == 2, parts[0] == "rooms", UUID(uuidString: parts[1]) != nil else { return nil }
        return parts[1].lowercased()
    }
}
