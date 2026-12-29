import AVFoundation
import CoreTransferable
import DraftKit
import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Turns what a person picks into files the server takes, in the app's own folder.
enum MediaImport {
    enum Problem: Error {
        case type(String), size(String), unreadable(String)
        var text: String {
            switch self {
            case .type(let name): "\(name): Draft can't take this type of file."
            case .size(let name): "\(name): files can be up to 50 MB."
            case .unreadable(let name): "Could not read \(name)."
            }
        }
    }

    static func file(at source: URL, name: String, into folder: URL) async throws -> OutboxFile {
        let type = UTType(filenameExtension: source.pathExtension) ?? .data
        let ext = source.pathExtension.lowercased()
        let stem = (name as NSString).deletingPathExtension
        let id = UUID().uuidString.lowercased()
        // The server refuses the formats an iPhone makes, HEIC and MOV. A JPEG is made again too, because it can say where it was taken.
        if type.conforms(to: .image), !RoomLimits.imageExtensions.contains(ext) || ["jpg", "jpeg"].contains(ext) {
            let place = folder.appending(path: "\(id).jpg")
            try await jpeg(source, to: place, name: name)
            return try finish(place, id: id, name: "\(stem).jpg", mime: "image/jpeg")
        }
        if type.conforms(to: .movie), ext != "mp4" {
            let place = folder.appending(path: "\(id).mp4")
            try await mp4(source, to: place, name: name)
            return try finish(place, id: id, name: "\(stem).mp4", mime: "video/mp4")
        }
        guard RoomLimits.fileExtensions.contains(ext) else { throw Problem.type(name) }
        let place = folder.appending(path: "\(id).\(ext)")
        do { try FileManager.default.copyItem(at: source, to: place) } catch { throw Problem.unreadable(name) }
        return try finish(place, id: id, name: name, mime: type.preferredMIMEType)
    }

    private static func finish(_ place: URL, id: String, name: String, mime: String?) throws -> OutboxFile {
        let size = (try? FileManager.default.attributesOfItem(atPath: place.path)[.size] as? Int) ?? 0
        guard size > 0, size <= RoomLimits.fileBytes else {
            try? FileManager.default.removeItem(at: place)
            throw size > 0 ? Problem.size(name) : Problem.unreadable(name)
        }
        return OutboxFile(id: id, name: name, sizeBytes: size, mime: mime, localName: place.lastPathComponent)
    }

    private static func jpeg(_ source: URL, to place: URL, name: String) async throws {
        try await Task.detached(priority: .userInitiated) {
            let options = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 4_096] as CFDictionary
            guard let image = CGImageSourceCreateWithURL(source as CFURL, nil).flatMap({ CGImageSourceCreateThumbnailAtIndex($0, 0, options) }),
                  let out = CGImageDestinationCreateWithURL(place as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { throw Problem.unreadable(name) }
            CGImageDestinationAddImage(out, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
            guard CGImageDestinationFinalize(out) else { throw Problem.unreadable(name) }
        }.value
    }

    private static func mp4(_ source: URL, to place: URL, name: String) async throws {
        let asset = AVURLAsset(url: source)
        guard let export = AVAssetExportSession(asset: asset, presetName: AVAssetExportPreset1280x720) else { throw Problem.unreadable(name) }
        export.shouldOptimizeForNetworkUse = true
        export.metadataItemFilter = .forSharing()
        do { try await export.export(to: place, as: .mp4) } catch { try? FileManager.default.removeItem(at: place); throw Problem.unreadable(name) }
    }
}

/// A picked photo or video as a file of ours. The one Photos gives is gone as soon as the picker is done with it.
struct PickedMedia: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { try PickedMedia($0) }
        FileRepresentation(importedContentType: .image) { try PickedMedia($0) }
    }
    init(_ received: ReceivedTransferredFile) throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "picked-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        url = folder.appending(path: received.file.lastPathComponent)
        try FileManager.default.copyItem(at: received.file, to: url)
    }
}

struct CameraView: UIViewControllerRepresentable {
    let onPick: (URL?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(onPick) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.mediaTypes = [UTType.image.identifier, UTType.movie.identifier]
        picker.videoQuality = .typeHigh
        picker.videoMaximumDuration = 120
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onPick: (URL?) -> Void
        init(_ onPick: @escaping (URL?) -> Void) { self.onPick = onPick }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { onPick(nil) }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let movie = info[.mediaURL] as? URL { return onPick(movie) }
            guard let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.85) else { return onPick(nil) }
            let place = FileManager.default.temporaryDirectory.appending(path: "Photo \(Date().formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false).timeSeparator(.omitted))).jpg")
            try? data.write(to: place)
            onPick(place)
        }
    }
}
