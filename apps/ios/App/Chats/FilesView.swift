import AVKit
import DraftKit
import Photos
import QuickLook
import SwiftUI

/// The files of one message. Pictures come first as a group, then everything else.
struct FilesView: View {
    let files: [RoomFile]
    let roomId: String
    @State private var opened: RoomFile?

    var body: some View {
        let images = files.filter { $0.kind == .image }
        VStack(alignment: .leading, spacing: 8) {
            if images.count == 1 { PictureTile(file: images[0], roomId: roomId) { opened = images[0] }.frame(maxWidth: 280).aspectRatio(4 / 3, contentMode: .fit) }
            else if !images.isEmpty {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: images.count == 2 || images.count == 4 ? 2 : 3), spacing: 4) {
                    ForEach(images) { file in PictureTile(file: file, roomId: roomId) { opened = file }.aspectRatio(1, contentMode: .fit) }
                }.frame(maxWidth: 300)
            }
            ForEach(files.filter { $0.kind == .video }) { VideoCard(file: $0, roomId: roomId) }
            ForEach(files.filter { $0.kind == .file }) { FileRow(file: $0, roomId: roomId) }
        }
        .padding(.top, 4)
        .fullScreenCover(item: $opened) { PictureViewer(files: images, roomId: roomId, current: $0.id) }
    }
}

private struct PictureTile: View {
    let file: RoomFile, roomId: String
    let open: () -> Void
    @Environment(FileStore.self) private var store
    @State private var image: UIImage?
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        Button { failed ? attempt += 1 : open() } label: {
            // The place keeps one shape, because the server does not say how large a picture is.
            Color(.surface).overlay {
                if let image { Image(uiImage: image).resizable().scaledToFill() }
                else if failed { Label("Tap to try again", systemImage: "arrow.clockwise").font(.footnote).foregroundStyle(Color(.textSecondary)) }
                else { BoneBlock(radius: 0) }
            }
            .clipShape(.rect(cornerRadius: 10)).overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Color(.line)) }.contentShape(.rect)
        }
        .buttonStyle(PressButton()).accessibilityLabel(file.name).accessibilityIdentifier("picture")
        .task(id: attempt) {
            failed = false
            do { image = try await store.picture(file, roomId: roomId) } catch is CancellationError {} catch { failed = true }
        }
    }
}

/// A video plays where it is. A short also shows its title, what it says and what it was made from.
private struct VideoCard: View {
    let file: RoomFile, roomId: String
    @Environment(FileStore.self) private var store
    @Environment(Toasts.self) private var toasts
    @State private var cover: UIImage?
    @State private var player: AVPlayer?
    @State private var isLoading = false
    @State private var showsSources = false

    var body: some View {
        let short = file.short
        VStack(alignment: .leading, spacing: 8) {
            ZStack {
                Color.black
                if let player { PlayerView(player: player) }
                else {
                    if let cover { Image(uiImage: cover).resizable().scaledToFill() }
                    Button(action: play) {
                        if isLoading { ProgressView().tint(.white).controlSize(.large) } else { Image(systemName: "play.circle.fill").font(.system(size: 54)).symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.5)) }
                    }.accessibilityLabel("Play \(short?.title ?? file.name)").accessibilityIdentifier("play-video")
                    if let seconds = short?.seconds, seconds > 0 {
                        Text(Duration.seconds(seconds).formatted(.time(pattern: .minuteSecond))).font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(.white).padding(6).background(.black.opacity(0.5), in: .rect(cornerRadius: 5))
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing).padding(8)
                    }
                }
            }
            .frame(maxWidth: short == nil ? 300 : 230).aspectRatio(short == nil ? 16 / 9 : 9 / 16, contentMode: .fit).clipShape(.rect(cornerRadius: 12))
            if let short {
                Text(short.title).font(.headline)
                if !short.summary.isEmpty { Text(short.summary).font(.subheadline).foregroundStyle(Color(.textSecondary)) }
                if !short.sources.isEmpty {
                    DisclosureGroup(short.sources.count == 1 ? "1 source" : "\(short.sources.count) sources", isExpanded: $showsSources) {
                        ForEach(Array(short.sources.enumerated()), id: \.offset) { Text($0.element).font(.footnote).foregroundStyle(Color(.textSecondary)).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4) }
                    }.font(.footnote.weight(.semibold)).frame(maxWidth: 300)
                }
            } else { Text(file.name).font(.footnote).foregroundStyle(Color(.textSecondary)).lineLimit(1) }
        }
        .task { if short?.hasCover == true { cover = try? await store.picture(file, roomId: roomId, cover: true) } }
        .onDisappear { player?.pause() }
    }

    private func play() {
        guard !isLoading else { return }
        isLoading = true
        Task {
            defer { isLoading = false }
            do {
                let made = AVPlayer(url: try await store.link(file.id).url)
                try? AVAudioSession.sharedInstance().setCategory(.playback)
                player = made
                made.play()
            } catch { toasts.show("Could not load the video.", isError: true) }
        }
    }
}

private struct PlayerView: UIViewControllerRepresentable {
    let player: AVPlayer
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        return controller
    }
    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {}
}

private struct FileRow: View {
    let file: RoomFile, roomId: String
    @Environment(\.workspace) private var workspace
    @Environment(FileStore.self) private var store
    @Environment(Toasts.self) private var toasts
    @State private var preview: URL?
    @State private var isLoading = false

    var body: some View {
        Button {
            isLoading = true
            Task {
                defer { isLoading = false }
                do { preview = try await store.file(file, roomId: roomId) } catch { if !workspace.isClosed { toasts.show("Could not load \(file.name).", isError: true) } }
            }
        } label: { FileLabel(name: file.name, size: file.sizeBytes, isLoading: isLoading) }
        .buttonStyle(PressButton()).disabled(isLoading).accessibilityIdentifier("file").quickLookPreview($preview)
    }
}

struct FileLabel: View {
    let name: String, size: Int
    var isLoading = false
    var body: some View {
        HStack(spacing: 10) {
            Group { if isLoading { ProgressView() } else { Image(systemName: name.hasSuffix(".pdf") ? "doc.richtext" : "doc.text") } }.frame(width: 32, height: 32).foregroundStyle(Color(.accent))
            VStack(alignment: .leading, spacing: 1) {
                Text(name).font(.subheadline.weight(.semibold)).foregroundStyle(Color(.textPrimary)).lineLimit(1).truncationMode(.middle)
                Text(Words.size(size)).font(.caption).foregroundStyle(Color(.textSecondary))
            }
            Spacer(minLength: 0)
        }
        .padding(8).frame(maxWidth: 300).background(Color(.raised), in: .rect(cornerRadius: 10)).overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Color(.line)) }.contentShape(.rect)
    }
}

/// A file that is still on its way out.
struct LocalFileTile: View {
    let file: OutboxFile
    var side: CGFloat = 120
    @Environment(\.workspace) private var workspace
    @State private var image: UIImage?
    var body: some View {
        if file.isImage || file.isVideo {
            Color(.surface).overlay {
                if let image { Image(uiImage: image).resizable().scaledToFill() }
                if file.isVideo { Image(systemName: "play.fill").font(.title2).foregroundStyle(.white).shadow(radius: 4) }
            }
            .frame(width: side, height: side).clipShape(.rect(cornerRadius: 10)).accessibilityLabel(file.name)
            .task {
                let url = workspace.rooms.localCopy(file)
                image = file.isImage ? await FileStore.small(url, side: side * 3) : try? await UIImage(cgImage: AVAssetImageGenerator(asset: AVURLAsset(url: url)).image(at: .zero).image)
            }
        } else { FileLabel(name: file.name, size: file.sizeBytes) }
    }
}

struct PictureViewer: View {
    let files: [RoomFile]
    let roomId: String
    @State var current: String
    @Environment(FileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var urls: [String: URL] = [:]
    @State private var failed: Set<String> = []
    @State private var note: String?

    var body: some View {
        NavigationStack {
            TabView(selection: $current) {
                ForEach(files) { file in
                    Group {
                        if let url = urls[file.id] { ZoomPicture(url: url) }
                        else if failed.contains(file.id) { Button("Could not load it. Try again") { Task { await load(file) } }.foregroundStyle(.white) }
                        else { Skeleton("Loading \(file.name)") { BoneBlock(radius: 0).aspectRatio(4 / 3, contentMode: .fit).environment(\.colorScheme, .dark) } }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity).tag(file.id).task { await load(file) }
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never)).background(.black).ignoresSafeArea(edges: .bottom)
            .overlay(alignment: .bottom) { if let note { Text(note).foregroundStyle(.white).padding(12).background(.black.opacity(0.7), in: .capsule).padding(30) } }
            .navigationTitle(files.count > 1 ? "\((files.firstIndex { $0.id == current } ?? 0) + 1) of \(files.count)" : "").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button { dismiss() } label: { Image(systemName: "xmark") }.accessibilityLabel("Close").accessibilityIdentifier("close-picture") }
                if let url = urls[current] {
                    ToolbarItem(placement: .topBarTrailing) { Button { save(url) } label: { Image(systemName: "square.and.arrow.down") }.accessibilityLabel("Save to Photos") }
                    ToolbarItem(placement: .topBarTrailing) { ShareLink(item: url).accessibilityLabel("Share") }
                }
            }
            .toolbarBackground(.black, for: .navigationBar).toolbarBackground(.visible, for: .navigationBar).toolbarColorScheme(.dark, for: .navigationBar).tint(.white)
        }
    }

    private func load(_ file: RoomFile) async {
        failed.remove(file.id)
        do { urls[file.id] = try await store.file(file, roomId: roomId) } catch is CancellationError {} catch { failed.insert(file.id) }
    }

    private func save(_ url: URL) {
        Task {
            do {
                try await PHPhotoLibrary.shared().performChanges { PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: url, options: nil) }
                note = "Saved"
            } catch { note = PHPhotoLibrary.authorizationStatus(for: .addOnly) == .denied ? "Allow Draft to add photos in iPhone Settings" : "Could not save it" }
            try? await Task.sleep(for: .seconds(2)); note = nil
        }
    }
}

private struct ZoomPicture: UIViewRepresentable {
    let url: URL
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> UIScrollView {
        let scroll = UIScrollView()
        scroll.maximumZoomScale = 5; scroll.delegate = context.coordinator; scroll.showsVerticalScrollIndicator = false; scroll.showsHorizontalScrollIndicator = false
        let picture = context.coordinator.picture
        picture.contentMode = .scaleAspectFit; picture.frame = scroll.bounds; picture.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        scroll.addSubview(picture)
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.zoom(_:)))
        tap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(tap)
        Task { picture.image = await FileStore.small(url, side: 3_000) }
        return scroll
    }
    func updateUIView(_ view: UIScrollView, context: Context) {}
    final class Coordinator: NSObject, UIScrollViewDelegate {
        let picture = UIImageView()
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }
        @objc func zoom(_ tap: UITapGestureRecognizer) {
            guard let scroll = tap.view as? UIScrollView else { return }
            if scroll.zoomScale > 1 { return scroll.setZoomScale(1, animated: true) }
            let at = tap.location(in: picture)
            scroll.zoom(to: CGRect(x: at.x - 60, y: at.y - 60, width: 120, height: 120), animated: true)
        }
    }
}
