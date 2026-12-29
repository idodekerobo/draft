import Foundation

/// A failed call. `refused` carries the server's own code, such as `room_not_found`.
public enum APIError: Error, Equatable, Sendable {
    case offline
    case signedOut
    case refused(code: String, status: Int, message: String?, field: String?)
    /// The server failed or the answer was lost, so the write may or may not have happened.
    case unclear(status: Int)
    case unreadable

    public var code: String? { if case .refused(let code, _, _, _) = self { return code } else { return nil } }

    /// The write may have happened: the answer was lost, or it came and could not be read.
    public var mayHaveSaved: Bool { if case .unclear = self { return true } else { return self == .unreadable } }

    /// Whether the same call can work later without a person changing anything.
    public var isTemporary: Bool {
        switch self {
        case .offline, .unclear, .signedOut: true
        case .refused(_, let status, _, _): status == 429
        case .unreadable: false
        }
    }
}

public protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, URLResponse)
}
extension URLSession {
    /// Keeps nothing on disk. The normal session saves answers and pictures outside the account's folder, where sign-out would miss them.
    public static let draft: URLSession = {
        let settings = URLSessionConfiguration.ephemeral
        settings.urlCache = nil
        settings.httpCookieStorage = nil
        return URLSession(configuration: settings)
    }()
}
extension URLSession: HTTPTransport {
    public func data(for request: URLRequest) async throws -> (Data, URLResponse) { try await data(for: request, delegate: nil) }
}

/// Calls Draft's API as the signed-in person.
public final class APIClient: Sendable {
    public let baseURL: URL
    private let transport: HTTPTransport
    private let token: @Sendable (_ refresh: Bool) async throws -> String
    private let onProblem: @Sendable (Problem) -> Void

    /// What the account must act on: the sign-in ended, or the workspace refused this person.
    public enum Problem: Sendable { case signedOut, denied }

    public init(baseURL: URL, transport: HTTPTransport, token: @escaping @Sendable (_ refresh: Bool) async throws -> String,
                onProblem: @escaping @Sendable (Problem) -> Void = { _ in }) {
        self.onProblem = onProblem
        self.baseURL = baseURL
        self.transport = transport
        self.token = token
    }

    public func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        try decode(try await send("GET", path, query: query, body: nil))
    }

    public func call<T: Decodable>(_ method: String, _ path: String, body: some Encodable = JSONValue.object([:])) async throws -> T {
        try decode(try await send(method, path, body: try DraftJSON.encoder.encode(body)))
    }

    public func run(_ method: String, _ path: String, query: [String: String] = [:], body: (any Encodable)? = nil) async throws {
        _ = try await send(method, path, query: query, body: try body.map { try DraftJSON.encoder.encode($0) })
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try DraftJSON.decoder.decode(T.self, from: data) } catch { throw APIError.unreadable }
    }

    private func attempt(_ request: URLRequest, refresh: Bool) async throws -> (data: Data, status: Int) {
        var request = request
        do { request.setValue("Bearer \(try await token(refresh))", forHTTPHeaderField: "Authorization") }
        catch APIError.signedOut { onProblem(.signedOut); throw APIError.signedOut }
        do {
            let (data, response) = try await transport.data(for: request)
            return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
        } catch let error as URLError where error.code == .cancelled { throw CancellationError() }
        catch is CancellationError { throw CancellationError() }
        catch {
            // A write whose connection broke halfway may have been taken.
            let neverLeft: Set<URLError.Code> = [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff, .secureConnectionFailed]
            if request.httpMethod != "GET", let code = (error as? URLError)?.code, !neverLeft.contains(code) { throw APIError.unclear(status: 0) }
            throw APIError.offline
        }
    }

    private func send(_ method: String, _ path: String, query: [String: String] = [:], body: Data?) async throws -> Data {
        guard var parts = URLComponents(string: baseURL.absoluteString + path) else { throw APIError.unreadable }
        if !query.isEmpty {
            parts.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
            // A plus is legal in a query, and servers read it as a space. Dates with an offset have one.
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url else { throw APIError.unreadable }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.httpMethod = method
        request.httpBody = body
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        // Without it the server counts a person's taps as agent use.
        request.setValue("desktop", forHTTPHeaderField: "x-draft-client")
        var answer = try await attempt(request, refresh: false)
        if answer.status == 401 { answer = try await attempt(request, refresh: true) }
        let status = answer.status
        if (200..<300).contains(status) { return answer.data }
        if status == 401 { onProblem(.signedOut); throw APIError.signedOut }
        if status == 403 { onProblem(.denied) }
        if status >= 500 || status == 0 || status == 408 { throw APIError.unclear(status: status) }
        let detail = try? JSONDecoder().decode(JSONValue.self, from: answer.data)
        throw APIError.refused(code: detail?["error"]?.string ?? detail?["code"]?.string ?? "http_\(status)", status: status,
                               message: detail?["message"]?.string, field: detail?["field"]?.string)
    }
}
