import DraftKit
import Network
import SwiftUI

@main
struct DraftApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var account = Account(environment: .current)
    @AppStorage("appearance") private var appearance = Appearance.system
    @Environment(\.scenePhase) private var scenePhase
    @State private var wasAway = true

    private var usageChoice: Analytics.Choice {
        switch account.phase {
        case .open(let workspace):
            guard account.isConfirmed else { return .unknown }
            return account.sharesUsage ? .on(.init(id: workspace.identity.id, email: workspace.identity.email, workspaceId: workspace.id)) : .off
        case .launching, .unreachable: return .unknown
        case .signedOut, .joinUnfinished, .noWorkspace, .disabled: return .off
        }
    }

    private var isSignedOut: Bool {
        switch account.phase {
        case .signedOut, .disabled, .noWorkspace, .joinUnfinished: true
        case .launching, .unreachable, .open: false
        }
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(account)
                .preferredColorScheme(appearance.scheme)
                .tint(Color(.accent))
                .task { await account.launch() }
                .task { await watchNetwork() }
                .onChange(of: usageChoice, initial: true) { _, choice in Analytics.apply(choice) }
                .onChange(of: isSignedOut) { _, out in if out { PushCenter.shared.signedOut() } }
        }
        .onChange(of: scenePhase) { _, phase in
            PrivacyCover.show(phase != .active && account.workspace != nil)
            switch phase {
            case .active:
                if wasAway { wasAway = false; Analytics.track(.appOpened) }
                Task { await account.enteredForeground() }
            case .background:
                wasAway = true
                Analytics.flush()
                BackgroundWork.finishSending(account)
            default: break
            }
        }
    }

    private func watchNetwork() async {
        var wasReachable: Bool?
        for await path in NWPathMonitor() {
            let reachable = path.status == .satisfied
            if reachable, wasReachable == false { await account.networkReturned() }
            wasReachable = reachable
        }
    }
}

/// iOS keeps a picture of the app for the app switcher. It must not show a private chat, also not one in a sheet or a viewer,
/// so the cover has a window above all of them.
@MainActor
enum PrivacyCover {
    private static var window: UIWindow?
    static func show(_ isShown: Bool) {
        guard isShown else { window?.isHidden = true; window = nil; return }
        guard window == nil, let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
        let cover = UIWindow(windowScene: scene)
        cover.windowLevel = .alert + 1
        cover.rootViewController = UIHostingController(rootView: Color(.background).ignoresSafeArea().overlay { RoundedRectangle(cornerRadius: 18).fill(LinearGradient.brand).frame(width: 72, height: 72) })
        cover.isHidden = false
        window = cover
    }
}

/// Gives a message or a file that is being sent the time iOS allows after the person leaves the app.
@MainActor
enum BackgroundWork {
    static func finishSending(_ account: Account) {
        guard let rooms = account.workspace?.rooms, rooms.isSending else { return account.enteredBackground() }
        var id = UIBackgroundTaskIdentifier.invalid
        var isDone = false
        func end() {
            guard !isDone else { return }
            isDone = true
            if UIApplication.shared.applicationState == .background { account.enteredBackground() }
            UIApplication.shared.endBackgroundTask(id)
        }
        id = UIApplication.shared.beginBackgroundTask { end() }
        Task {
            while !isDone, UIApplication.shared.applicationState == .background, rooms.isSending { try? await Task.sleep(for: .milliseconds(300)) }
            end()
        }
    }
}

extension DraftEnvironment {
    static let current: DraftEnvironment = {
        func text(_ key: String) -> String {
            guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String, !value.isEmpty else {
                fatalError("\(key) is missing. Run apps/ios/scripts/configure.sh before you build.")
            }
            return value
        }
        func url(_ key: String) -> URL { URL(string: text(key))! }
        return DraftEnvironment(name: text("DraftEnvironment"), apiURL: url("DraftAPIURL"), webURL: url("DraftWebURL"), supabaseURL: url("DraftSupabaseURL"),
                                supabaseKey: text("DraftSupabaseKey"), callbackScheme: text("DraftCallbackScheme"))
    }()
}

enum Appearance: String, CaseIterable, Identifiable {
    case system, light, dark
    var id: String { rawValue }
    var label: String { rawValue.capitalized }
    var scheme: ColorScheme? { self == .system ? nil : self == .light ? .light : .dark }
}
