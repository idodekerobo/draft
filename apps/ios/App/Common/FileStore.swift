import DraftKit
import ImageIO
import Observation
import UIKit

/// Links and downloads of files in chats. Downloads live in the workspace's temporary folder, which sign-out deletes.
@MainActor
@Observable final class FileStore {
    private let api: RoomsAPI
    @ObservationIgnored private var links: [String: (urls: RoomFileURLs, until: Date)] = [:]
    @ObservationIgnored private var waiting: [String: [CheckedContinuation<RoomFileURLs, Error>]] = [:]
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var downloads: [String: Task<URL, Error>] = [:]
    private let pictures = NSCache<NSString, UIImage>()
    /// Links last an hour. A little less, so one never ends while a picture loads.
    private static let linkLife: TimeInterval = 50 * 60

    private let root: URL

    init(api: RoomsAPI, folder: URL) { self.api = api; root = folder; pictures.totalCostLimit = 120 * 1024 * 1024 }

    /// Asks for every link needed in the same moment with one call.
    func link(_ id: String, fresh: Bool = false) async throws -> RoomFileURLs {
        if !fresh, let held = links[id], held.until > .now { return held.urls }
        return try await withCheckedThrowingContinuation { continuation in
            waiting[id, default: []].append(continuation)
            timer = timer ?? Task {
                try? await Task.sleep(for: .milliseconds(30))
                timer = nil
                await fetchLinks()
            }
        }
    }

    private func fetchLinks() async {
        let asked = waiting
        waiting = [:]
        let ids = Array(asked.keys)
        for start in stride(from: 0, to: ids.count, by: 100) {
            let batch = Array(ids[start..<min(start + 100, ids.count)])
            let answer: Result<[String: RoomFileURLs], Error>
            do { answer = .success(try await api.fileURLs(batch)) } catch { answer = .failure(error) }
            for id in batch {
                let result = answer.flatMap { urls in
                    urls[id].map(Result.success) ?? .failure(APIError.refused(code: "file_unavailable", status: 404, message: nil, field: nil))
                }
                if case .success(let urls) = result { links[id] = (urls, Date().addingTimeInterval(Self.linkLife)) }
                asked[id]?.forEach { $0.resume(with: result) }
            }
        }
    }

    /// The file on this phone, downloaded when needed. It keeps its own name, because that shows in a preview and when shared.
    func file(_ file: RoomFile, roomId: String) async throws -> URL {
        let place = root.appending(path: "\(roomId)/\(file.id)/\(safe(file.name))")
        return try await download(place, key: file.id) { fresh in try await self.link(file.id, fresh: fresh).url }
    }

    private func safe(_ name: String) -> String { name.replacingOccurrences(of: "/", with: "-") }

    private func download(_ place: URL, key: String, from link: @escaping (Bool) async throws -> URL) async throws -> URL {
        if FileManager.default.fileExists(atPath: place.path) { return place }
        if let running = downloads[key] { return try await running.value }
        let task = Task {
            for fresh in [false, true] {
                let (temporary, answer) = try await URLSession.draft.download(from: try await link(fresh))
                defer { try? FileManager.default.removeItem(at: temporary) }
                guard (answer as? HTTPURLResponse)?.statusCode == 200 else { continue }
                try Task.checkCancellation()
                guard FileManager.default.fileExists(atPath: root.path) else { throw CancellationError() }
                try FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
                try? FileManager.default.removeItem(at: place)
                try FileManager.default.moveItem(at: temporary, to: place)
                try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: place.path)
                return place
            }
            throw APIError.refused(code: "file_unavailable", status: 404, message: nil, field: nil)
        }
        downloads[key] = task
        defer { downloads[key] = nil }
        return try await task.value
    }

    func picture(_ file: RoomFile, roomId: String, cover: Bool = false) async throws -> UIImage {
        let key = cover ? "\(file.id)-cover" : file.id
        if let held = pictures.object(forKey: key as NSString) { return held }
        let place: URL
        if cover {
            place = try await download(root.appending(path: "\(roomId)/\(file.id)/cover.jpg"), key: key) { fresh in
                guard let url = try await self.link(file.id, fresh: fresh).coverUrl else { throw APIError.unreadable }
                return url
            }
        } else { place = try await self.file(file, roomId: roomId) }
        guard let image = await Self.small(place, side: 1_000) else { throw APIError.unreadable }
        pictures.setObject(image, forKey: key as NSString, cost: Int(image.size.width * image.size.height * image.scale * image.scale * 4))
        return image
    }

    /// Reads a picture at the size it is shown, so a large photo does not fill the memory.
    nonisolated static func small(_ url: URL, side: CGFloat) async -> UIImage? {
        await Task.detached(priority: .userInitiated) {
            guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
            let options = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: side] as CFDictionary
            return CGImageSourceCreateThumbnailAtIndex(source, 0, options).map { UIImage(cgImage: $0) }
        }.value
    }

    /// The person can no longer read these rooms.
    func forget(rooms ids: Set<String>) {
        downloads.values.forEach { $0.cancel() }
        links = [:]
        pictures.removeAllObjects()
        for id in ids { try? FileManager.default.removeItem(at: root.appending(path: id)) }
    }
}
