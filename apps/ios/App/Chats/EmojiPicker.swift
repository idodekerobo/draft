import DraftKit
import SwiftUI

/// A sheet of emoji in the iPhone's own shape: search on top, sections that scroll down, a category bar below.
struct EmojiPickerSheet: View {
    let pick: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var section: Int?
    private let columns = Array(repeating: GridItem(.flexible(), spacing: 0), count: 8)
    private static let frequent = -1
    private static let icons = [0: "face.smiling", 1: "hand.raised", 3: "pawprint", 4: "fork.knife", 5: "car", 6: "soccerball", 7: "lightbulb", 8: "number", 9: "flag"]

    var body: some View {
        VStack(spacing: 0) {
            TextField("Search emoji", text: $search).textFieldStyle(BoxField()).autocorrectionDisabled().textInputAutocapitalization(.never)
                .padding(.horizontal, 12).padding(.top, 20).padding(.bottom, 8).accessibilityIdentifier("emoji-search")
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVGrid(columns: columns, spacing: 2, pinnedViews: .sectionHeaders) {
                        if search.isEmpty {
                            Section { ForEach(RecentEmoji.list, id: \.self) { cell($0, skins: nil) } } header: { heading("Frequently used", id: Self.frequent) }
                            ForEach(EmojiList.groups) { group in
                                Section { ForEach(group.emojis) { cell($0.emoji, skins: $0.skins) } } header: { heading(group.name, id: group.id) }
                            }
                        } else {
                            ForEach(EmojiList.search(search)) { cell($0.emoji, skins: $0.skins) }
                        }
                    }.padding(.horizontal, 8)
                    if !search.isEmpty, EmojiList.search(search).isEmpty { Text("No emoji found.").foregroundStyle(Color(.textSecondary)).padding(24) }
                }
                .scrollDismissesKeyboard(.immediately)
                if search.isEmpty { bar(proxy) }
            }
        }
        .background(Color(.background)).foregroundStyle(Color(.textPrimary))
        .presentationDetents([.fraction(0.65), .large]).presentationDragIndicator(.visible)
    }

    private func heading(_ name: String, id: Int) -> some View {
        Text(name).font(.footnote.weight(.semibold)).foregroundStyle(Color(.textSecondary)).padding(.horizontal, 4).padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading).background(Color(.background)).id("section-\(id)").accessibilityAddTraits(.isHeader)
    }

    /// Press and hold shows the skin tones of an emoji that has them.
    private func cell(_ emoji: String, skins: [String]?) -> some View {
        Button { choose(emoji) } label: { Text(emoji).font(.system(size: 30)).frame(maxWidth: .infinity, minHeight: 44).contentShape(.rect) }
            .buttonStyle(PressButton())
            .modifier(SkinTones(skins: skins, choose: choose))
            .accessibilityIdentifier("emoji-\(emoji)")
    }

    private func bar(_ proxy: ScrollViewProxy) -> some View {
        HStack(spacing: 0) {
            ForEach([(Self.frequent, "Frequently used", "clock")] + EmojiList.groups.map { ($0.id, $0.name, Self.icons[$0.id] ?? "face.smiling") }, id: \.0) { id, name, icon in
                Button { section = id; proxy.scrollTo("section-\(id)", anchor: .top) } label: {
                    Image(systemName: icon).frame(maxWidth: .infinity, minHeight: 40).foregroundStyle(section == id ? Color(.accent) : Color(.textSecondary))
                        .background(section == id ? Color(.selected) : .clear, in: .rect(cornerRadius: 8))
                }.buttonStyle(PressButton()).accessibilityLabel(name)
            }
        }
        .padding(.horizontal, 6).padding(.top, 6)
        .overlay(alignment: .top) { Rectangle().fill(Color(.line)).frame(height: 1) }
    }

    private func choose(_ emoji: String) { dismiss(); pick(emoji) }

    private struct SkinTones: ViewModifier {
        let skins: [String]?
        let choose: (String) -> Void
        func body(content: Content) -> some View {
            if let skins { content.contextMenu { ForEach(skins, id: \.self) { skin in Button(skin) { choose(skin) } } } }
            else { content }
        }
    }
}
