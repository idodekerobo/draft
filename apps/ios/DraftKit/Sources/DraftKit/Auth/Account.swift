import AuthenticationServices
import Foundation
import Observation
import Supabase

/// Everything that is open for one signed-in person in one workspace.
@MainActor
public final class OpenWorkspace {
    public let identity: Identity
    public let id: String
    public let api: WorkspaceAPI
    public let rooms: RoomsEngine
    public let home: HomeEngine
    public let roomsAPI: RoomsAPI
    /// Downloads for this person. Closing the workspace deletes it, and nothing makes it again, so a late download has no place to land.
    public let temporaryFolder: URL
    /// For exports. Only this sign-in has it, so an export that ends after a sign-out has no place to land.
    public let exportFolder: URL
    public private(set) var isClosed = false
    let store: LocalStore

    init(identity: Identity, id: String, client: APIClient, signals: SignalSource?, store: LocalStore) {
        self.identity = identity
        self.id = id
        self.store = store
        temporaryFolder = FileManager.default.temporaryDirectory.appending(path: "draft-\(identity.id)-\(id)", directoryHint: .isDirectory)
        exportFolder = temporaryFolder.appending(path: "exports-\(UUID().uuidString)", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: exportFolder, withIntermediateDirectories: true)
        api = WorkspaceAPI(client: client, workspaceId: id)
        roomsAPI = HTTPRoomsAPI(client: client, workspaceId: id)
        rooms = RoomsEngine(viewerId: identity.id, api: roomsAPI, store: store, signals: signals)
        home = HomeEngine(api: api, store: store, signals: signals)
        maySend = false
    }

    /// Whether the server confirmed since the last start or return that this person may still write here.
    var maySend: Bool {
        get { rooms.maySend }
        set { rooms.maySend = newValue; home.maySend = newValue }
    }

    func start() { rooms.start(); home.start() }
    func pause() { rooms.pause(); home.pause() }
    func close() {
        isClosed = true
        rooms.stop(); home.stop()
        try? FileManager.default.removeItem(at: exportFolder)
    }
}

/// Lets one sign-in write to the Keychain until it ends. A late token refresh of an ended sign-in then changes nothing.
final class SignInGate: AuthLocalStorage, @unchecked Sendable {
    private let storage: SecureStorage
    private let lock = NSLock()
    private var isClosed = false
    init(_ storage: SecureStorage) { self.storage = storage }

    func store(key: String, value: Data) throws { try lock.withLock { if !isClosed { try storage.store(key: key, value: value) } } }
    func retrieve(key: String) throws -> Data? { try lock.withLock { isClosed ? nil : try storage.retrieve(key: key) } }
    func remove(key: String) throws { try lock.withLock { if !isClosed { try storage.remove(key: key) } } }
    @discardableResult func close() -> Bool { lock.withLock { isClosed = true; return storage.clear() } }
}

/// Who is signed in on this phone, and what may open for them.
@MainActor
@Observable
public final class Account {
    public enum Phase {
        case launching
        case signedOut(notice: String?)
        case open(OpenWorkspace)
        case joinUnfinished
        case noWorkspace
        case disabled
        /// Signed in, with nothing saved on the phone and no answer from the server.
        case unreachable
    }
    struct Confirmed: Codable { var identity: Identity; var workspaceId: String; var at: Date }

    public private(set) var phase = Phase.launching
    public let environment: DraftEnvironment
    public private(set) var isBusy = false
    /// The person's last known choice about usage data.
    public private(set) var sharesUsage = false
    /// Whether the server answered for this sign-in since the app started. Until then `sharesUsage` can be out of date.
    public private(set) var isConfirmed = false

    @ObservationIgnored private let folder: URL
    @ObservationIgnored private var client: SupabaseClient
    @ObservationIgnored private var gate: SignInGate
    /// Goes up whenever a sign-in ends. Answers that belong to an older one are dropped.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var verifying: Task<Void, Never>?
    static let offlineGrace: TimeInterval = 30 * 86_400

    public init(environment: DraftEnvironment, folder: URL? = nil) {
        self.environment = environment
        self.folder = folder ?? URL.applicationSupportDirectory.appending(path: "Draft/\(environment.name)", directoryHint: .isDirectory)
        (client, gate) = Self.makeClient(environment)
        // The Keychain outlives a deleted app. A new install starts signed out.
        if !FileManager.default.fileExists(atPath: self.folder.path) {
            gate.close()
            (client, gate) = Self.makeClient(environment)
            try? FileManager.default.createDirectory(at: self.folder, withIntermediateDirectories: true)
        }
        // The app was closed during a sign-out, so it is finished before anything opens.
        if FileManager.default.fileExists(atPath: leaving.path) {
            let isCleared = gate.close()
            (client, gate) = Self.makeClient(environment)
            deleteEverything(finished: isCleared)
        }
    }

    private var leaving: URL { folder.appending(path: "signing-out") }
    /// The mark stays when the Keychain could not be cleared, so the next launch tries again.
    private func deleteEverything(finished: Bool) {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        for file in files where file.lastPathComponent != leaving.lastPathComponent { try? FileManager.default.removeItem(at: file) }
        Self.clearTemporaryFiles()
        if finished { try? FileManager.default.removeItem(at: leaving) }
    }

    private static func makeClient(_ environment: DraftEnvironment) -> (SupabaseClient, SignInGate) {
        let gate = SignInGate(SecureStorage(service: "draft.\(environment.name)"))
        let client = SupabaseClient(supabaseURL: environment.supabaseURL, supabaseKey: environment.supabaseKey, options: .init(
            auth: .init(storage: gate, redirectToURL: environment.signInCallback, flowType: .pkce, emitLocalSessionAsInitialSession: true), global: .init(session: .draft)))
        return (client, gate)
    }

    // MARK: Opening

    public func launch() async {
        guard let session = client.auth.currentSession else { return phase = .signedOut(notice: nil) }
        let userId = session.user.id.uuidString.lowercased()
        if let saved = confirmed(), saved.identity.id.lowercased() == userId, Date().timeIntervalSince(saved.at) < Self.offlineGrace {
            open(saved.identity, saved.workspaceId)
        }
        await confirm()
        workspace?.start()
    }

    /// Holds what waits to be sent until the server answers. With no answer it asks again and again.
    private func confirm() async {
        if workspace?.maySend == true {
            // An answer on its way is older than this question.
            await verifying?.value
            workspace?.maySend = false
        }
        await verify()
        asking?.cancel()
        guard workspace?.maySend == false else { return }
        asking = Task { [weak self] in
            var pause = 2
            while true {
                try? await Task.sleep(for: .seconds(pause))
                pause = min(60, pause * 2)
                guard !Task.isCancelled, let self, !isInBackground, workspace?.maySend == false else { return }
                await verify()
            }
        }
    }
    @ObservationIgnored private var asking: Task<Void, Never>?

    public var workspace: OpenWorkspace? { if case .open(let workspace) = phase { return workspace } else { return nil } }

    /// Asks the server what this person may open now. Only a clear answer changes anything.
    public func verify() async {
        if let verifying { return await verifying.value }
        let asked = generation
        let task = Task { [self] in
            defer { verifying = nil }
            do {
                let identity: Identity = try await apiClient().get("/whoami")
                guard asked == generation else { return }
                switch identity.access {
                case .ready(let workspaceId):
                    if let workspace, workspace.id != workspaceId || workspace.identity.id != identity.id { closeWorkspace(deleting: true); phase = .launching }
                    if workspace == nil {
                        open(identity, workspaceId)
                        if !isInBackground { workspace?.start() }
                    }
                    workspace?.maySend = true
                    sharesUsage = identity.analyticsConsent ?? false
                    isConfirmed = true
                    save(Confirmed(identity: identity, workspaceId: workspaceId, at: .now))
                case .disabled: closeWorkspace(deleting: true); phase = .disabled
                case .joinUnfinished: closeWorkspace(deleting: true); phase = .joinUnfinished
                case .noWorkspace: closeWorkspace(deleting: true); phase = .noWorkspace
                }
            } catch {
                guard asked == generation else { return }
                // The sign-in is good and Draft has no such person any more.
                if case .refused(_, 404, _, _)? = error as? APIError { closeWorkspace(deleting: true); return phase = .disabled }
                if workspace == nil { phase = .unreachable }
            }
        }
        verifying = task
        await task.value
    }

    private func open(_ identity: Identity, _ workspaceId: String) {
        let place = folder.appending(path: "\(identity.id)/\(workspaceId)", directoryHint: .isDirectory)
        guard let store = (try? LocalStore(folder: place)) ?? rebuilt(place) else { return phase = .unreachable }
        sharesUsage = identity.analyticsConsent ?? false
        phase = .open(OpenWorkspace(identity: identity, id: workspaceId, client: apiClient(), signals: SupabaseSignals(client: client), store: store))
    }

    /// The saved copy cannot be opened, so it is set aside and made again from the server.
    private func rebuilt(_ place: URL) -> LocalStore? {
        try? FileManager.default.moveItem(at: place, to: place.appendingPathExtension("damaged-\(Int(Date().timeIntervalSince1970))"))
        return try? LocalStore(folder: place)
    }

    private func closeWorkspace(deleting: Bool) {
        isConfirmed = false
        guard let workspace else {
            if deleting, let saved = confirmed() { try? FileManager.default.removeItem(at: folder.appending(path: saved.identity.id)) ; forgetConfirmed() }
            return
        }
        workspace.close()
        if deleting {
            try? workspace.store.destroy()
            try? FileManager.default.removeItem(at: workspace.temporaryFolder)
            try? FileManager.default.removeItem(at: folder.appending(path: workspace.identity.id))
            forgetConfirmed()
            Self.clearTemporaryFiles()
        } else { workspace.store.close() }
    }

    private var confirmedFile: URL { folder.appending(path: "account.json") }
    private func confirmed() -> Confirmed? { (try? Data(contentsOf: confirmedFile)).flatMap { try? DraftJSON.decoder.decode(Confirmed.self, from: $0) } }
    private func save(_ confirmed: Confirmed) {
        #if os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        #else
        let options: Data.WritingOptions = .atomic
        #endif
        try? DraftJSON.encoder.encode(confirmed).write(to: confirmedFile, options: options)
    }
    private func forgetConfirmed() { try? FileManager.default.removeItem(at: confirmedFile) }

    static func clearTemporaryFiles() {
        URLCache.shared.removeAllCachedResponses()
        #if os(iOS)
        let files = (try? FileManager.default.contentsOfDirectory(at: FileManager.default.temporaryDirectory, includingPropertiesForKeys: nil)) ?? []
        files.forEach { try? FileManager.default.removeItem(at: $0) }
        #endif
    }

    // MARK: Calls

    private func apiClient() -> APIClient {
        let client = client, asked = generation
        return APIClient(baseURL: environment.apiURL, transport: URLSession.draft, token: { refresh in
            do {
                return try await (refresh ? client.auth.refreshSession() : client.auth.session).accessToken
            } catch let error as URLError { throw error.code == .cancelled ? CancellationError() : APIError.offline }
            catch is CancellationError { throw CancellationError() }
            catch let error as AuthError {
                // The server refused the sign-in. Anything else, such as a server error, can pass.
                if case .api(_, _, _, let response) = error, response.statusCode >= 500 || response.statusCode == 429 { throw APIError.unclear(status: response.statusCode) }
                throw APIError.signedOut
            }
            catch { throw APIError.offline }
        }, onProblem: { [weak self] problem in
            Task { @MainActor in
                guard let self, self.generation == asked else { return }
                switch problem {
                case .signedOut: self.expire()
                case .denied: if self.workspace != nil { await self.verify() }
                }
            }
        })
    }

    // MARK: Signing in

    public enum SignInProblem: Error, Equatable { case wrongPassword, unconfirmedEmail, offline, cancelled, other }

    public func signIn(email: String, password: String) async throws(SignInProblem) {
        try await signIn { _ = try await $0.signIn(email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password) }
    }

    public func signInWithGoogle() async throws(SignInProblem) {
        let callback = environment.signInCallback
        try await signIn { auth in
            _ = try await auth.signInWithOAuth(provider: .google, redirectTo: callback) { $0.prefersEphemeralWebBrowserSession = false }
        }
    }

    private func signIn(_ work: @MainActor (AuthClient) async throws -> Void) async throws(SignInProblem) {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        let asked = generation
        do { try await work(client.auth) } catch { throw Self.problem(error) }
        guard asked == generation else { return }
        phase = .launching
        await verify()
        workspace?.start()
    }

    private static func problem(_ error: Error) -> SignInProblem {
        if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin { return .cancelled }
        if error is CancellationError { return .cancelled }
        if error is URLError { return .offline }
        switch (error as? AuthError)?.errorCode {
        case .some(.invalidCredentials): return .wrongPassword
        case .some(.emailNotConfirmed): return .unconfirmedEmail
        default: return .other
        }
    }

    // MARK: Signing out

    /// Ends this sign-in on this phone, also with no connection, and deletes what the app saved.
    public func signOut() async {
        let old = client, token = old.auth.currentSession?.accessToken
        try? Data().write(to: leaving)
        let isCleared = end(deleting: true, notice: nil)
        deleteEverything(finished: isCleared)
        try? await old.auth.signOut(scope: .local)
        // The Keychain is already empty, so the library has no token left to tell the server with.
        guard let token else { return }
        var request = URLRequest(url: environment.supabaseURL.appending(path: "auth/v1/logout").appending(queryItems: [URLQueryItem(name: "scope", value: "local")]), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue(environment.supabaseKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        _ = try? await URLSession.draft.data(for: request)
    }

    /// The server no longer accepts this sign-in. Unsent messages stay for the same person.
    private func expire() { end(deleting: false, notice: "Sign in again to continue.") }

    @discardableResult private func end(deleting: Bool, notice: String?) -> Bool {
        generation += 1
        verifying?.cancel()
        verifying = nil
        closeWorkspace(deleting: deleting)
        let isCleared = gate.close()
        (client, gate) = Self.makeClient(environment)
        phase = .signedOut(notice: notice)
        return isCleared
    }

    public func share(usage isOn: Bool) async throws {
        guard let workspace else { return }
        try await workspace.api.save(analytics: isOn)
        // A question that was already on its way holds the old choice.
        await verifying?.value
        guard self.workspace === workspace else { return }
        sharesUsage = isOn
        if var saved = confirmed(), saved.identity.id == workspace.identity.id { saved.identity.analyticsConsent = isOn; save(saved) }
        await verify()
    }

    // MARK: App life

    @ObservationIgnored private var isInBackground = false

    public func enteredForeground() async {
        isInBackground = false
        guard workspace != nil else { return }
        await confirm()
        workspace?.start()
    }

    public func enteredBackground() { isInBackground = true; workspace?.pause() }

    public func networkReturned() async {
        if case .unreachable = phase { return await launch() }
        guard workspace != nil else { return }
        await confirm()
        workspace?.rooms.networkReturned()
        await workspace?.home.reload()
    }
}
