import DraftKit
import SwiftUI

/// A growing message box. SwiftUI's `TextField` cannot color part of its text, so this wraps `UITextView`.
struct MentionTextField: UIViewRepresentable {
    let prompt: String
    @Binding var text: String
    @Binding var isFocused: Bool
    /// Names to mark where they are written as `@Name`.
    let names: [String]
    private static let lines: CGFloat = 8

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = true
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.accessibilityIdentifier = "composer"
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        view.accessibilityLabel = prompt
        // Text put there by the app, such as a saved draft or a picked name, is typed on from its end.
        if view.text != text {
            view.text = text
            view.selectedRange = NSRange(location: view.textStorage.length, length: 0)
            context.coordinator.startsAtEnd = !view.isFirstResponder
        }
        style(view)
        guard isFocused != view.isFirstResponder else { return }
        // Changing focus during a view update is not allowed.
        DispatchQueue.main.async {
            if context.coordinator.parent.isFocused { view.becomeFirstResponder() } else { view.resignFirstResponder() }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0, width.isFinite else { return nil }
        let line = UIFont.preferredFont(forTextStyle: .body).lineHeight
        let needed = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let height = min(max(needed, line), line * Self.lines)
        uiView.isScrollEnabled = needed > height + 0.5
        return CGSize(width: width, height: ceil(height))
    }

    /// Restyles in place, so the cursor stays where it is.
    fileprivate func style(_ view: UITextView) {
        let base: [NSAttributedString.Key: Any] = [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: UIColor(resource: .textPrimary)]
        view.typingAttributes = base
        // Restyling would break a word that the keyboard is still composing.
        guard view.markedTextRange == nil else { return }
        let storage = view.textStorage
        storage.beginEditing()
        storage.setAttributes(base, range: NSRange(location: 0, length: storage.length))
        for range in Mentions.ranges(in: view.text, names: names) {
            storage.addAttributes([.foregroundColor: UIColor(named: "AccentColor") ?? view.tintColor!, .backgroundColor: UIColor(resource: .selected)], range: range)
        }
        storage.endEditing()
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: MentionTextField
        /// UIKit moves the cursor to the start on the first tap into text the app put there.
        var startsAtEnd = false
        init(_ parent: MentionTextField) { self.parent = parent }
        func textViewDidChange(_ view: UITextView) { parent.text = view.text; parent.style(view) }
        func textViewDidBeginEditing(_ view: UITextView) {
            if !parent.isFocused { parent.isFocused = true }
            guard startsAtEnd else { return }
            startsAtEnd = false
            // After the tap has placed its cursor.
            DispatchQueue.main.async { view.selectedRange = NSRange(location: view.textStorage.length, length: 0) }
        }
        func textViewDidEndEditing(_ view: UITextView) { if parent.isFocused { parent.isFocused = false } }
    }
}
