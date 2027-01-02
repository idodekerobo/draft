import DraftKit
import SwiftUI

/// What a chat opens from a message. One value, so one sheet can change into the next.
enum MessageSheet: Identifiable {
    case menu(RoomMessage)
    case picker(RoomMessage)
    case names(RoomMessage)
    var id: String {
        switch self {
        case .menu(let message): "menu-\(message.id)"
        case .picker(let message): "picker-\(message.id)"
        case .names(let message): "names-\(message.id)"
        }
    }
}

extension RoomsEngine {
    /// A tap on an emoji. It shows at once, and says so when the server did not take it.
    func react(_ message: RoomMessage, _ emoji: String, on: Bool, toasts: Toasts) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if on { RecentEmoji.remember(emoji) }
        Task {
            do { try await react(message, emoji: emoji, on: on) }
            catch { toasts.show(RoomsEngine.message(for: error), isError: true) }
        }
    }
}

enum RecentEmoji {
    private static let key = "recentEmoji"
    static var list: [String] {
        let held = UserDefaults.standard.stringArray(forKey: key) ?? []
        return Array((held + RoomReaction.quick.filter { !held.contains($0) }).prefix(16))
    }
    static func remember(_ emoji: String) {
        let held = UserDefaults.standard.stringArray(forKey: key) ?? []
        UserDefaults.standard.set(Array(([emoji] + held.filter { $0 != emoji }).prefix(16)), forKey: key)
    }
}

/// The reactions under a message, wrapping onto more lines.
struct ReactionPills: View {
    let message: RoomMessage
    let viewerId: String
    /// Who added each one, in the order of the reactions.
    let names: [String]
    let react: (String, Bool) -> Void
    let showNames: () -> Void
    let add: () -> Void

    var body: some View {
        Wrap(spacing: 6) {
            ForEach(Array(message.reactions.enumerated()), id: \.element.id) { index, reaction in
                let mine = reaction.userIds.contains(viewerId)
                HStack(spacing: 5) {
                    Text(reaction.emoji).font(.callout)
                    Text("\(reaction.count)").font(.footnote.weight(mine ? .semibold : .regular)).monospacedDigit()
                }
                .modifier(Pill(isOn: mine))
                .onTapGesture { react(reaction.emoji, !mine) }
                .onLongPressGesture(minimumDuration: 0.35) { showNames() }
                .accessibilityElement(children: .ignore)
                .accessibilityAddTraits(mine ? [.isButton, .isSelected] : .isButton)
                .accessibilityLabel("\(reaction.emoji), \(reaction.count) \(reaction.count == 1 ? "reaction" : "reactions"): \(index < names.count ? names[index] : "")")
                .accessibilityAction { react(reaction.emoji, !mine) }
                .accessibilityIdentifier("reaction-\(reaction.emoji)")
            }
            Button(action: add) { Image(systemName: "face.smiling").font(.footnote).modifier(Pill(isOn: false)) }
                .buttonStyle(PressButton()).accessibilityLabel("Add reaction").accessibilityIdentifier("add-reaction")
        }
        .padding(.top, 3)
    }

    private struct Pill: ViewModifier {
        let isOn: Bool
        func body(content: Content) -> some View {
            content.foregroundStyle(isOn ? Color(.accent) : Color(.textSecondary)).padding(.horizontal, 10).frame(minWidth: 46, minHeight: 32)
                .background(isOn ? Color(.selected) : Color(.surface), in: .capsule)
                .overlay { Capsule().strokeBorder(isOn ? Color(.accent) : .clear) }
                .contentShape(.capsule)
        }
    }
}

/// Lays views out in rows, as words wrap.
private struct Wrap: Layout {
    let spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let places = place(subviews, width: proposal.width ?? .infinity)
        return CGSize(width: places.map(\.maxX).max() ?? 0, height: places.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, frame) in zip(subviews, place(subviews, width: bounds.width)) {
            view.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), proposal: ProposedViewSize(frame.size))
        }
    }

    private func place(_ subviews: Subviews, width: CGFloat) -> [CGRect] {
        var at = CGPoint.zero, rowHeight: CGFloat = 0
        return subviews.map { view in
            let size = view.sizeThatFits(.unspecified)
            if at.x > 0, at.x + size.width > width { at = CGPoint(x: 0, y: at.y + rowHeight + spacing); rowHeight = 0 }
            let frame = CGRect(origin: at, size: size)
            at.x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            return frame
        }
    }
}

struct ReactionNames: View {
    let message: RoomMessage
    let viewerId: String
    let nameOf: (String) -> String

    var body: some View {
        List(message.reactions) { reaction in
            HStack(alignment: .firstTextBaseline, spacing: 14) {
                Text(reaction.emoji).font(.title3)
                Text(reaction.names(viewerId: viewerId, nameOf: nameOf))
            }.listRowBackground(Color(.raised))
        }
        .scrollContentBackground(.hidden).background(Color(.background))
        .presentationDetents([.medium]).presentationDragIndicator(.visible)
    }
}
