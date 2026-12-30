import AVFoundation
import DraftKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Where a message is written. The text and files are saved as they change, so leaving loses nothing.
struct Composer: View {
    let roomId: String
    let threadRootId: String?
    let prompt: String
    @Binding var editing: RoomMessage?
    let onSent: () -> Void

    @Environment(\.workspace) private var workspace
    @Environment(\.scenePhase) private var scenePhase
    @Environment(Toasts.self) private var toasts
    @State private var draft = Draft()
    @State private var editText = ""
    @State private var picked: [PhotosPickerItem] = []
    @State private var sheet: Sheet?
    @State private var asksForCamera = false
    @State private var isFocused = false
    private enum Sheet: String, Identifiable { case camera, photos, files; var id: String { rawValue } }

    private var engine: RoomsEngine { workspace.rooms }
    private var place: String { threadRootId ?? roomId }
    private var preparing: Int { engine.preparing[place] ?? 0 }
    private var text: Binding<String> { editing == nil ? $draft.text : $editText }
    /// Counted as the server counts it.
    private var length: Int { text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count }
    private var isTooLong: Bool { length > RoomLimits.messageCharacters }
    private var extraFiles: Int { editing == nil ? draft.files.count - RoomLimits.filesPerMessage : 0 }
    private var canSend: Bool {
        if isTooLong || extraFiles > 0 { return false }
        return editing == nil ? !draft.isEmpty && preparing == 0 : !editText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !engine.isOffline
    }

    private var mentionable: [RoomPerson] {
        engine.room(roomId).map { Mentions.mentionable(in: $0, people: engine.people, viewerId: engine.viewerId) } ?? []
    }
    private var suggestions: [RoomPerson] {
        guard isFocused, let typed = Mentions.query(in: text.wrappedValue) else { return [] }
        return Mentions.matching(mentionable, query: typed)
    }

    var body: some View {
        pickers
        .onAppear { draft = engine.draft(place); showEdit() }
        .onDisappear { engine.saveDrafts() }
        .onChange(of: draft) { engine.keep(draft: draft, place: place) }
        .onChange(of: scenePhase) { engine.saveDrafts() }
        .onChange(of: engine.draftChanges) { draft = engine.draft(place) }
        .onChange(of: editing) { showEdit() }
    }

    private func showEdit() {
        guard let message = editing else { return }
        editText = engine.edits[message.id]?.text ?? message.body
        isFocused = true
    }

    private var pickers: some View {
        box
        .photosPicker(isPresented: shows(.photos), selection: $picked, maxSelectionCount: max(1, RoomLimits.filesPerMessage - draft.files.count), matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
        .onChange(of: picked) { _, items in if !items.isEmpty { picked = []; addPhotos(items) } }
        .fileImporter(isPresented: shows(.files), allowedContentTypes: [.item], allowsMultipleSelection: true) { if case .success(let urls) = $0 { addFiles(urls) } }
        .fullScreenCover(isPresented: shows(.camera)) {
            CameraView { url in sheet = nil; if let url { add(count: 1) { [(url, url.lastPathComponent, true)] } } }.ignoresSafeArea()
        }
        .alert("Draft can't use the camera", isPresented: $asksForCamera) {
            Button("Open Settings") { UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!) }
            Button("Not now", role: .cancel) {}
        } message: { Text("Allow the camera in iPhone Settings to take photos and videos here.") }
    }

    private var box: some View {
        VStack(alignment: .leading, spacing: 0) {
            if editing != nil {
                HStack {
                    Text(engine.isOffline ? "Editing needs a connection" : "Editing message").font(.footnote.weight(.semibold)).foregroundStyle(Color(.textSecondary))
                    Spacer()
                    Button("Cancel") { stopEditing(forget: true) }.font(.footnote.weight(.semibold)).accessibilityIdentifier("cancel-edit")
                }.padding(.horizontal, 14).padding(.top, 10)
            }
            ForEach(suggestions) { person in
                Button { text.wrappedValue = Mentions.complete(text.wrappedValue, with: person) } label: {
                    HStack(spacing: 10) { Avatar(id: person.id, name: person.name, size: 24); Text(person.name) }.padding(.horizontal, 14).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                }.buttonStyle(PressButton()).accessibilityIdentifier("mention-\(person.id)")
            }
            if !suggestions.isEmpty { Divider().overlay(Color(.line)) }
            if editing == nil, !draft.files.isEmpty || preparing > 0 { tiles }
            MentionTextField(prompt: prompt, text: text, isFocused: $isFocused, names: mentionable.map(\.name))
                .overlay(alignment: .topLeading) {
                    if text.wrappedValue.isEmpty { Text(prompt).foregroundStyle(Color(.textSecondary)).lineLimit(1).allowsHitTesting(false).accessibilityHidden(true) }
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
            if isTooLong { Text("\(length - RoomLimits.messageCharacters) characters too long").font(.footnote).foregroundStyle(Color(.bad)).padding(.horizontal, 14) }
            if extraFiles > 0 { Text("Send up to 10 files at a time. Take out \(extraFiles).").font(.footnote).foregroundStyle(Color(.bad)).padding(.horizontal, 14) }
            HStack(spacing: 4) {
                if editing == nil {
                    Menu {
                        Button("Photos", systemImage: "photo.on.rectangle") { sheet = .photos }
                        if UIImagePickerController.isSourceTypeAvailable(.camera) { Button("Camera", systemImage: "camera", action: openCamera) }
                        Button("Files", systemImage: "folder") { sheet = .files }
                        if UIPasteboard.general.hasImages { Button("Paste picture", systemImage: "doc.on.clipboard", action: paste) }
                    } label: { Image(systemName: "plus").font(.body.weight(.semibold)).frame(width: 36, height: 36).background(Color(.surface), in: .circle).frame(width: 44, height: 44) }
                    .accessibilityLabel("Add photos or files").accessibilityIdentifier("attach")
                }
                Spacer()
                Button(action: submit) {
                    Image(systemName: editing == nil ? "paperplane.fill" : "checkmark").font(.body.weight(.semibold)).foregroundStyle(canSend ? Color(.onFill) : Color(.textSecondary))
                        .frame(width: 40, height: 34).background(canSend ? Color(.fill) : Color(.surface), in: .rect(cornerRadius: 8)).frame(width: 48, height: 44)
                }.disabled(!canSend).accessibilityLabel(editing == nil ? "Send" : "Save").accessibilityIdentifier("send")
            }.padding(.horizontal, 6).padding(.bottom, 4)
        }
        .foregroundStyle(Color(.textPrimary))
        .background(Color(.raised), in: .rect(cornerRadius: 14)).overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(.line)) }
        .padding(.horizontal, 10).padding(.vertical, 8).background(Color(.background))
    }

    private var tiles: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(draft.files) { file in
                    LocalFileTile(file: file, side: 72).overlay(alignment: .topTrailing) {
                        Button { draft.files.removeAll { $0.id == file.id }; engine.save(draft: draft, place: place); engine.deleteFiles([file]) } label: {
                            Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.65)).font(.title3).frame(width: 36, height: 36, alignment: .topTrailing)
                        }.offset(x: 6, y: -6).accessibilityLabel("Remove \(file.name)")
                    }
                }
                ForEach(0..<preparing, id: \.self) { _ in ProgressView().frame(width: 72, height: 72).background(Color(.surface), in: .rect(cornerRadius: 10)).accessibilityLabel("Preparing a file") }
            }.padding(.horizontal, 14).padding(.top, 14)
        }
    }

    private func shows(_ kind: Sheet) -> Binding<Bool> { Binding(get: { sheet == kind }, set: { if !$0, sheet == kind { sheet = nil } }) }

    // MARK: Sending

    private func submit() {
        guard canSend else { return }
        if let message = editing {
            let words = editText.trimmingCharacters(in: .whitespacesAndNewlines)
            stopEditing(forget: false)
            if words != message.body || engine.isSaving(edit: message.id) { Task { await engine.edit(message, body: words) } } else { engine.forgetEdit(message.id) }
            return
        }
        let sent = draft
        guard engine.send(roomId: roomId, threadRootId: threadRootId, body: sent.text.trimmingCharacters(in: .whitespacesAndNewlines), files: sent.files) else {
            return toasts.show("Your phone could not save the message. Free some space and try again.", isError: true)
        }
        draft = Draft()
        onSent()
    }

    private func stopEditing(forget: Bool) {
        if forget, let editing { engine.forgetEdit(editing.id) }
        editing = nil
        editText = ""
        isFocused = false
    }

    // MARK: Files

    private func openCamera() {
        Task { if await AVCaptureDevice.requestAccess(for: .video) { sheet = .camera } else { asksForCamera = true } }
    }

    private func paste() {
        guard let data = UIPasteboard.general.image?.jpegData(compressionQuality: 0.9) else { return }
        add(count: 1) {
            let url = FileManager.default.temporaryDirectory.appending(path: "Pasted picture.jpg")
            try data.write(to: url)
            return [(url, url.lastPathComponent, true)]
        }
    }

    private func addPhotos(_ items: [PhotosPickerItem]) {
        for (index, item) in items.enumerated() {
            add(count: 1) {
                guard let media = try await item.loadTransferable(type: PickedMedia.self) else { throw MediaImport.Problem.unreadable("item \(index + 1)") }
                return [(media.url, media.url.lastPathComponent, true)]
            }
        }
    }

    private func addFiles(_ urls: [URL]) {
        add(count: urls.count) { urls.map { ($0, $0.lastPathComponent, false) } }
    }

    private func add(count: Int, _ sources: @escaping () async throws -> [(url: URL, name: String, isOurs: Bool)]) {
        engine.keep(draft: draft, place: place)
        guard engine.reserve(count, in: place) else { return toasts.show("Send up to 10 files at a time.", isError: true) }
        let folder = engine.localCopy(OutboxFile(name: "", sizeBytes: 0, mime: nil, localName: "x")).deletingLastPathComponent()
        let engine = engine, place = place
        Task {
            defer { engine.release(count, in: place) }
            do {
                for source in try await sources() {
                    let isOpen = !source.isOurs && source.url.startAccessingSecurityScopedResource()
                    defer { if isOpen { source.url.stopAccessingSecurityScopedResource() }; if source.isOurs { try? FileManager.default.removeItem(at: source.url) } }
                    do { engine.attach(try await MediaImport.file(at: source.url, name: source.name, into: folder), to: place) }
                    catch let problem as MediaImport.Problem { toasts.show(problem.text, isError: true) }
                }
            } catch let problem as MediaImport.Problem { toasts.show(problem.text, isError: true) }
            catch { toasts.show("Could not read that file.", isError: true) }
        }
    }
}
