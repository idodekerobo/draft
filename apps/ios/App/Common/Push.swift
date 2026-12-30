import DraftKit
import Observation
import SwiftUI
import UserNotifications

/// What the app knows about push notifications. The server decides who is told what.
@MainActor @Observable
final class PushCenter {
    static let shared = PushCenter()
    private(set) var token: String?
    private(set) var permission = UNAuthorizationStatus.notDetermined
    /// A tapped notification, kept until the app is ready to open it.
    var opened: PushTarget?
    /// The room on screen, which needs no banner.
    var visibleRoom: String?

    static var isSandbox: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }

    func received(token data: Data) { token = data.map { String(format: "%02x", $0) }.joined() }

    /// Asks Apple for this install's token, only when the person already allows notifications.
    func refresh() async {
        permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        if permission == .authorized { UIApplication.shared.registerForRemoteNotifications() }
    }

    func ask() async {
        // The screen tests cannot answer the system's question.
        guard !UserDefaults.standard.bool(forKey: "noPushPrompt") else { return }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        await refresh()
    }

    /// After a sign-out this phone must get nothing, also when the server could not be told.
    func signedOut() {
        UIApplication.shared.unregisterForRemoteNotifications()
        token = nil
        opened = nil
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        UNUserNotificationCenter.current().setBadgeCount(0)
    }

    func clearDelivered(roomId: String) {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let ids = delivered.filter { $0.request.content.threadIdentifier == roomId }.map(\.request.identifier)
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushCenter.shared.received(token: deviceToken)
    }

    /// Nothing to tell the person: the next launch asks again.
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {}

    // Completion handlers, not the async forms: those answer off the main thread, and UIKit stops the app for it on a tap.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let room = PushTarget(userInfo: notification.request.content.userInfo)?.roomId
        let isOnScreen = room != nil && room == PushCenter.shared.visibleRoom
        completionHandler(isOnScreen ? [] : [.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        if let target = PushTarget(userInfo: response.notification.request.content.userInfo) { PushCenter.shared.opened = target }
        completionHandler()
    }
}
