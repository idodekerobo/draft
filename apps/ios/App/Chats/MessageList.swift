import SwiftUI
import UIKit

/// A chat's rows, newest first. The list is turned upside down, so it starts at the end and rows added above move nothing.
struct MessageList<Row: Identifiable & Equatable, Content: View>: UIViewControllerRepresentable where Row.ID: Hashable & Sendable {
    let rows: [Row]
    /// Goes to the end when it changes.
    var toEnd = 0
    /// The row to open at, or to bring to the top when it changes.
    var target: Row.ID?
    let onNearStart: () -> Void
    let onAtEnd: (Bool) -> Void
    @ViewBuilder let content: (Row) -> Content

    func makeUIViewController(context: Context) -> MessageListController<Row, Content> { MessageListController(self) }
    func updateUIViewController(_ controller: MessageListController<Row, Content>, context: Context) { controller.update(self, animated: !context.environment.accessibilityReduceMotion) }
}

final class MessageListController<Row: Identifiable & Equatable, Content: View>: UIViewController, UICollectionViewDelegate where Row.ID: Hashable & Sendable {
    private var list: MessageList<Row, Content>
    private var held: [Row.ID: Row] = [:]
    private var order: [Row.ID] = []
    private var isAtEnd = true
    private var isPlaced = false
    private var collection: UICollectionView!
    private var source: UICollectionViewDiffableDataSource<Int, Row.ID>!

    init(_ list: MessageList<Row, Content>) { self.list = list; super.init(nibName: nil, bundle: nil) }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        let item = NSCollectionLayoutItem(layoutSize: .init(widthDimension: .fractionalWidth(1), heightDimension: .estimated(64)))
        let group = NSCollectionLayoutGroup.vertical(layoutSize: .init(widthDimension: .fractionalWidth(1), heightDimension: .estimated(64)), subitems: [item])
        collection = UICollectionView(frame: view.bounds, collectionViewLayout: UICollectionViewCompositionalLayout(section: NSCollectionLayoutSection(group: group)))
        collection.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        collection.backgroundColor = .clear
        collection.transform = CGAffineTransform(scaleX: 1, y: -1)
        collection.contentInsetAdjustmentBehavior = .never
        collection.contentInset = UIEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)
        collection.keyboardDismissMode = .interactive
        collection.allowsSelection = false
        collection.delegate = self
        // A tap on the clock would go to the newest message, because the list is upside down.
        collection.scrollsToTop = false
        collection.accessibilityIdentifier = "messages"
        view.addSubview(collection)
        let cell = UICollectionView.CellRegistration<UICollectionViewCell, Row.ID> { [weak self] cell, _, id in
            guard let self, let row = self.held[id] else { return }
            cell.contentConfiguration = UIHostingConfiguration { self.list.content(row).id(id) }.margins(.all, 0)
            cell.contentView.transform = CGAffineTransform(scaleX: 1, y: -1)
        }
        source = .init(collectionView: collection) { $0.dequeueConfiguredReusableCell(using: cell, for: $1, item: $2) }
        apply(list.rows)
    }

    func update(_ next: MessageList<Row, Content>, animated: Bool) {
        let goesToEnd = next.toEnd != list.toEnd
        let target = next.target != list.target ? next.target : nil
        list = next
        guard isViewLoaded else { return }
        apply(next.rows)
        if goesToEnd { scrollToEnd(animated: animated) }
        else if let target { bring(target) }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard !isPlaced, view.bounds.height > 0 else { return }
        isPlaced = true
        if let target = list.target { bring(target) }
        isAtEnd = collection.contentOffset.y < 80
        DispatchQueue.main.async { [list, isAtEnd] in list.onAtEnd(isAtEnd) }
    }

    /// Twice, because rows that were never drawn only have a guessed height the first time.
    private func bring(_ id: Row.ID) {
        guard let index = source.indexPath(for: id) else { return }
        for _ in 0..<2 {
            collection.scrollToItem(at: index, at: .bottom, animated: false)
            collection.layoutIfNeeded()
        }
        if collection.contentOffset.y < endOffset.y { collection.contentOffset = endOffset }
    }

    private func apply(_ rows: [Row]) {
        var changed: [Row.ID] = []
        var next: [Row.ID: Row] = [:]
        var ids: [Row.ID] = []
        ids.reserveCapacity(rows.count)
        for row in rows where next[row.id] == nil {
            if let old = held[row.id], old != row { changed.append(row.id) }
            next[row.id] = row
            ids.append(row.id)
        }
        guard ids != order || !changed.isEmpty else { return }
        // While the person reads further up, the row they look at stays where it is.
        let anchor = isAtEnd ? nil : collection.indexPathsForVisibleItems.sorted().first { next[order[$0.item]] != nil }.flatMap { index in
            collection.layoutAttributesForItem(at: index).map { (id: order[index.item], y: $0.frame.minY) }
        }
        held = next
        order = ids
        var snapshot = NSDiffableDataSourceSnapshot<Int, Row.ID>()
        snapshot.appendSections([0])
        snapshot.appendItems(ids)
        snapshot.reconfigureItems(changed)
        source.apply(snapshot, animatingDifferences: false)
        if let anchor, let index = source.indexPath(for: anchor.id) {
            collection.layoutIfNeeded()
            if let y = collection.layoutAttributesForItem(at: index)?.frame.minY, abs(y - anchor.y) > 0.5 { collection.contentOffset.y += y - anchor.y }
        }
    }

    private var endOffset: CGPoint { CGPoint(x: 0, y: -collection.contentInset.top) }
    private func scrollToEnd(animated: Bool) {
        // A long way is a jump, because an animation over thousands of rows would build them all.
        collection.setContentOffset(endOffset, animated: animated && collection.contentOffset.y < 3_000)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        let now = scrollView.contentOffset.y < 80
        guard isPlaced, now != isAtEnd else { return }
        isAtEnd = now
        DispatchQueue.main.async { [list] in list.onAtEnd(now) }
    }

    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        if indexPath.item >= order.count - 12 { DispatchQueue.main.async { [weak self] in self?.list.onNearStart() } }
    }
}
