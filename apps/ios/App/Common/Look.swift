import DraftKit
import SwiftUI

extension LinearGradient {
    static let brand = LinearGradient(colors: [Color(red: 1, green: 0.871, blue: 0.349), Color(red: 1, green: 0.569, blue: 0.302)], startPoint: .leading, endPoint: .trailing)
}

/// What every button Draft draws itself does under a finger: it shrinks a little at once.
private struct Press: ViewModifier {
    let isPressed: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func body(content: Content) -> some View {
        content.scaleEffect(isPressed && !reduceMotion ? 0.98 : 1).animation(.timingCurve(0.23, 1, 0.32, 1, duration: 0.12), value: isPressed)
    }
}

/// For a button whose label draws everything.
struct PressButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { configuration.label.opacity(configuration.isPressed ? 0.7 : 1).modifier(Press(isPressed: configuration.isPressed)) }
}

/// Press and hold that shows it is being held: the view lights up and draws in until the action runs.
struct HoldAction: ViewModifier {
    var fill = Color.clear
    var scale = 0.97
    let action: () -> Void
    @State private var isHeld = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .background(isHeld ? fill : .clear, in: .rect(cornerRadius: 10))
            .scaleEffect(isHeld && !reduceMotion ? scale : 1)
            // The short wait keeps a tap or the start of a scroll from flashing.
            .animation(isHeld ? .easeOut(duration: 0.22).delay(0.08) : .easeOut(duration: 0.12), value: isHeld)
            .onLongPressGesture(minimumDuration: 0.35) {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                action()
            } onPressingChanged: { isHeld = $0 }
    }
}

struct PrimaryButton: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.body.weight(.semibold)).foregroundStyle(Color(.onFill))
            .padding(.horizontal, 18).padding(.vertical, 12).frame(minHeight: 44)
            .background(Color(.fill), in: .rect(cornerRadius: 10)).opacity(isEnabled ? configuration.isPressed ? 0.8 : 1 : 0.4).modifier(Press(isPressed: configuration.isPressed))
    }
}

struct SecondaryButton: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.body.weight(.medium)).foregroundStyle(Color(.textPrimary))
            .padding(.horizontal, 18).padding(.vertical, 12).frame(minHeight: 44)
            .background(Color(.raised), in: .rect(cornerRadius: 10))
            .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Color(.line)) }.opacity(isEnabled ? configuration.isPressed ? 0.7 : 1 : 0.4).modifier(Press(isPressed: configuration.isPressed))
    }
}

struct BoxField: TextFieldStyle {
    func _body(configuration: TextField<Self._Label>) -> some View {
        configuration.padding(.horizontal, 14).padding(.vertical, 11).frame(minHeight: 48).background(Color(.raised), in: .rect(cornerRadius: 10))
            .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Color(.line)) }
    }
}

/// A person's square picture, as in Slack. Draft has no photos, so it shows initials on a steady color.
struct Avatar: View {
    let id: String
    let name: String
    var isAgent = false
    var size: CGFloat = 36

    private static let hues: [Double] = [0.02, 0.08, 0.13, 0.28, 0.42, 0.53, 0.6, 0.7, 0.8, 0.92]
    private var initials: String { name.split(separator: " ").prefix(2).compactMap { $0.first.map(String.init) }.joined().uppercased() }

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
            .fill(isAgent ? AnyShapeStyle(LinearGradient.brand) : AnyShapeStyle(Color(hue: Self.hues[id.utf8.reduce(0) { ($0 &* 31 &+ Int($1)) & 0xffff } % Self.hues.count], saturation: 0.5, brightness: 0.55)))
            .overlay {
                // Draft's mark is the plain gradient, as in the app icon.
                if !isAgent { Text(initials).font(.system(size: size * 0.4, weight: .semibold)).foregroundStyle(.white) }
            }
            .frame(width: size, height: size).accessibilityHidden(true)
    }
}

struct CountBadge: View {
    let count: Int
    var body: some View {
        Text(count > 99 ? "99+" : "\(count)").font(.caption.weight(.bold)).monospacedDigit().foregroundStyle(Color(.onFill))
            .padding(.horizontal, 7).frame(minWidth: 22, minHeight: 20).background(Color(.fill), in: .capsule).accessibilityLabel("\(count) unread")
    }
}

struct Failed: View {
    let text: String
    let retry: () async -> Void
    @State private var isTrying = false
    var body: some View {
        VStack(spacing: 12) {
            Text(text).foregroundStyle(Color(.textSecondary)).multilineTextAlignment(.center)
            Button(isTrying ? "Trying…" : "Try again") { isTrying = true; Task { await retry(); isTrying = false } }.disabled(isTrying).buttonStyle(SecondaryButton())
        }
        .padding(24).frame(maxWidth: .infinity)
    }
}

/// One thin line, because saved content stays readable with no connection.
struct OfflineLine: View {
    let isOffline: Bool
    var body: some View {
        if isOffline {
            Label("No connection", systemImage: "wifi.slash").font(.footnote.weight(.medium)).foregroundStyle(Color(.textSecondary))
                .frame(maxWidth: .infinity).padding(.vertical, 6).background(Color(.surface), ignoresSafeAreaEdges: []).accessibilityIdentifier("offline")
        }
    }
}

@MainActor @Observable
final class Toasts {
    struct Toast: Equatable { let text: String; let isError: Bool; var undo: String? }
    private(set) var current: Toast?
    @ObservationIgnored private(set) var action: (() -> Void)?
    @ObservationIgnored private var timer: Task<Void, Never>?

    func show(_ text: String, isError: Bool = false, undo: (() -> Void)? = nil) {
        current = Toast(text: text, isError: isError, undo: undo == nil ? nil : "Undo")
        action = undo
        UIAccessibility.post(notification: .announcement, argument: text)
        timer?.cancel()
        timer = Task { try? await Task.sleep(for: .seconds(undo == nil ? 3 : 6)); if !Task.isCancelled { hide() } }
    }
    func error(_ error: Error) { if !(error is CancellationError) { show(RoomsEngine.message(for: error), isError: true) } }
    func hide() { current = nil; action = nil }
}

struct ToastView: View {
    let toasts: Toasts
    var body: some View {
        Group {
            if let toast = toasts.current {
                HStack(spacing: 12) {
                    if toast.isError { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Color(.bad)) }
                    Text(toast.text).font(.callout)
                    if let undo = toast.undo { Button(undo) { toasts.action?(); toasts.hide() }.font(.callout.weight(.semibold)) }
                }
                .foregroundStyle(Color(.textPrimary)).padding(.horizontal, 16).padding(.vertical, 12)
                .background(Color(.raised), in: .rect(cornerRadius: 12)).overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color(.line)) }
                .shadow(color: .black.opacity(0.15), radius: 12, y: 4).padding(.horizontal, 16).padding(.top, 4)
                .transition(.move(edge: .top).combined(with: .opacity)).onTapGesture { toasts.hide() }.accessibilityIdentifier("toast")
            }
        }
        .animation(.snappy, value: toasts.current)
    }
}

enum Words {
    static func time(_ date: Date) -> String { date.formatted(date: .omitted, time: .shortened) }
    static func day(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return "Today" }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        if calendar.isDate(date, equalTo: .now, toGranularity: .year) { return date.formatted(.dateTime.weekday(.wide).month(.wide).day()) }
        return date.formatted(.dateTime.month(.wide).day().year())
    }
    /// The time today, then the day. For list rows.
    static func short(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return time(date) }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
    static func moment(_ date: Date) -> String { "\(short(date))\(Calendar.current.isDateInToday(date) ? "" : ", \(time(date))")" }
    static func ago(_ date: Date) -> String { date.formatted(.relative(presentation: .named)) }
    static func length(_ seconds: TimeInterval) -> String {
        seconds < 60 ? "\(max(1, Int(seconds)))s" : seconds < 3600 ? "\(Int(seconds) / 60)m \(Int(seconds) % 60)s" : "\(Int(seconds) / 3600)h \(Int(seconds) % 3600 / 60)m"
    }
    static func size(_ bytes: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file) }
}
