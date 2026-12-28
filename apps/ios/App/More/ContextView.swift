import DraftKit
import SwiftUI

struct ContextView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Pages.self) private var pages
    @State private var search = ""
    private var context: Loaded<ContextSnapshot?> { pages.context }

    var body: some View {
        LoadedView(loaded: context, what: "your context", reload: load) { snapshot in
            if let snapshot {
                let documents = search.isEmpty ? snapshot.documents : snapshot.documents.filter { $0.title.localizedCaseInsensitiveContains(search) || $0.content.localizedCaseInsensitiveContains(search) }
                List {
                    ForEach(ContextDocument.sections(documents), id: \.title) { section in
                        Section(section.title) { ForEach(section.documents) { document in NavigationLink(document.title, value: Route.document(document)).accessibilityIdentifier("document-\(document.path)") } }.listRowBackground(Color(.raised))
                    }
                    if documents.isEmpty { Text("Nothing matches “\(search)”.").foregroundStyle(Color(.textSecondary)).listRowBackground(Color.clear) }
                    else { Text("Updated \(Words.ago(snapshot.createdAt))").font(.footnote).foregroundStyle(Color(.textSecondary)).listRowBackground(Color.clear) }
                }.searchable(text: $search, prompt: "Search context").refreshable { await load() }
            } else { ContentUnavailableView("Draft is still learning about your team", systemImage: "book.closed", description: Text("Context shows here after the first update.")) }
        } skeleton: {
            SkeletonList("Loading your context") {
                ForEach([3, 4, 2], id: \.self) { count in
                    Section { ForEach(0..<count, id: \.self) { Bone(.body, [150, 210, 120, 180][$0]) } } header: { Bone(.footnote, 80) }
                }
            }
        }
        .page().navigationTitle("Context").toolbar { if context.value??.documents.isEmpty == false { ExportButton { Image(systemName: "square.and.arrow.up") } } }
        .task { await load() }
    }
    private func load() async { await context.load { try await workspace.api.context() } }
}

struct DocumentView: View {
    let document: ContextDocument
    var body: some View {
        ScrollView { MarkdownView(document.text).textSelection(.enabled).foregroundStyle(Color(.textPrimary)).padding(20).frame(maxWidth: .infinity, alignment: .leading) }
            .page().navigationTitle(document.title).navigationBarTitleDisplayMode(.inline)
    }
}

/// Downloads the export, shares the file, then deletes it. The link itself opens everything, so nobody sees it.
struct ExportButton<Label: View>: View {
    @ViewBuilder let label: Label
    @Environment(\.workspace) private var workspace
    @Environment(Toasts.self) private var toasts
    @State private var file: SharedFile?
    @State private var isBusy = false
    struct SharedFile: Identifiable { let id = UUID(); let url: URL }

    var body: some View {
        Button {
            isBusy = true
            Task {
                defer { isBusy = false }
                do { file = SharedFile(url: try await workspace.api.exportContext(into: workspace.exportFolder)) }
                catch let error as APIError where error.code == "no_context_yet" { toasts.show("There is no context to export yet.") }
                catch { if !workspace.isClosed { toasts.show("Could not export your context. Try again.", isError: true) } }
            }
        } label: { if isBusy { ProgressView() } else { label } }
        .disabled(isBusy).accessibilityLabel("Export context").accessibilityIdentifier("export-context")
        .sheet(item: $file) { item in
            ShareSheet(url: item.url).presentationDetents([.medium, .large]).onDisappear { try? FileManager.default.removeItem(at: item.url.deletingLastPathComponent()) }
        }
    }
}

struct ShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: [url], applicationActivities: nil) }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
