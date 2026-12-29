import SwiftUI

/// Stands in for a page while it first loads. The content is made of bones in the shape of that page.
struct Skeleton<Content: View>: View {
    let label: String
    @ViewBuilder let content: Content
    @State private var isShown = false
    init(_ label: String, @ViewBuilder content: () -> Content) { self.label = label; self.content = content() }

    var body: some View {
        content.opacity(isShown ? 1 : 0)
            // A quick answer shows no skeleton, so nothing flashes.
            .task { try? await Task.sleep(for: .milliseconds(150)); isShown = true }
            .accessibilityElement(children: .ignore).accessibilityLabel(label)
    }
}

/// A skeleton for the pages that are grouped lists. It is a real list, so its rows are where the content will be.
struct SkeletonList<Content: View>: View {
    let label: String
    @ViewBuilder let content: Content
    init(_ label: String, @ViewBuilder content: () -> Content) { self.label = label; self.content = content() }
    var body: some View { Skeleton(label) { List { content.listRowBackground(Color(.raised)) }.scrollDisabled(true).page() } }
}

/// One line of text that is not there yet. It is as tall as real text in that font, also when the person made text larger.
struct Bone: View {
    let font: Font
    let width: CGFloat?
    init(_ font: Font = .body, _ width: CGFloat? = nil) { self.font = font; self.width = width }
    var body: some View {
        Text(" ").font(font).frame(maxWidth: width ?? .infinity, alignment: .leading)
            .overlay { RoundedRectangle(cornerRadius: 4).fill(Color(.line)).padding(.vertical, 3).modifier(Pulse()) }
    }
}

struct BoneBlock: View {
    var width: CGFloat?
    var height: CGFloat?
    var radius: CGFloat = 10
    var body: some View { RoundedRectangle(cornerRadius: radius).fill(Color(.line)).frame(width: width, height: height).modifier(Pulse()) }
}

private struct Pulse: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isDim = false
    func body(content: Content) -> some View {
        content
            // Only the opacity repeats. With `withAnimation` the page's own layout joins in and never stops moving.
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.9).repeatForever()) { $0.opacity(isDim ? 0.5 : 1) }
            .onAppear { isDim = !reduceMotion }
    }
}

// MARK: Shapes that more than one screen uses

/// A name above some words, beside a picture.
struct MessageBones: View {
    var count = 3
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(0..<count, id: \.self) { row in
                HStack(alignment: .top, spacing: 10) {
                    BoneBlock(width: 36, height: 36, radius: 8)
                    VStack(alignment: .leading, spacing: 2) { Bone(.body, 110); Bone(.body, [230, 160, 200][row % 3]) }
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The cards of "Needs you".
struct CardBones: View {
    var body: some View {
        VStack(spacing: 12) {
            ForEach(0..<3, id: \.self) { _ in
                VStack(alignment: .leading, spacing: 8) {
                    Bone(.caption, 70); Bone(.body, 220); Bone(.subheadline)
                    HStack(spacing: 10) { BoneBlock(width: 96, height: 44); BoneBlock(width: 96, height: 44) }.padding(.top, 4)
                }.padding(16).background(Color(.raised), in: .rect(cornerRadius: 14)).overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(.line)) }
            }
        }
    }
}
