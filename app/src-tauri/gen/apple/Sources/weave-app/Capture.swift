// WVE-301. One private, local Page for testing Pencil input in the Tauri
// shell. This scratchpad never adopts a pairing or reads a Session.
import PencilKit
import UIKit

typealias EncodeCapture = @convention(c) (UnsafePointer<UInt8>, Int, UnsafePointer<CChar>) -> Bool

@_cdecl("weave_open_capture")
func openCapture(_ encode: @escaping EncodeCapture) {
    DispatchQueue.main.async {
        guard UIDevice.current.userInterfaceIdiom == .pad,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive }),
              let root = scene.keyWindow?.rootViewController,
              root.presentedViewController == nil else { return }
        let page = CapturePage()
        page.encode = encode
        let navigation = UINavigationController(rootViewController: page)
        navigation.modalPresentationStyle = .fullScreen
        root.present(navigation, animated: true)
    }
}

private struct Draft: Codable {
    var id = UUID().uuidString
    var drawing = PKDrawing().dataRepresentation()
    var text = ""
}

private struct Snapshot: Encodable {
    struct Ink: Encodable {
        let drawing: Data
        let png: Data
        let bounds: [CGFloat]
    }
    let id: String
    let text: String
    let ink: Ink?
}

private final class CapturePage: UIViewController, PKCanvasViewDelegate, UITextViewDelegate {
    var encode: EncodeCapture?
    private let canvas = PKCanvasView()
    private let picker = PKToolPicker()
    private let text = UITextView()
    private let prompt = UILabel()
    private let status = UILabel()
    private let sheet = UIView()
    private let scroll = UIScrollView()
    private var draft = Draft()
    private var checkpoint: URL?
    private let saves = DispatchQueue(label: "com.veezee.weave.quick-note")
    private var revision = 0
    private var saveFailed = false
    private var writing = false
    private var pageHeight: NSLayoutConstraint!
    private let paperWidth: CGFloat = 900

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Quick note"
        view.backgroundColor = .systemGroupedBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(close))
        navigationItem.rightBarButtonItems = [
            UIBarButtonItem(barButtonSystemItem: .action, target: self, action: #selector(share)),
            item("keyboard", "Type", #selector(typeText)),
            item("pencil.tip", "Drawing tools", #selector(draw)),
            item("arrow.uturn.backward", "Undo", #selector(undoEdit))
        ]
        navigationItem.rightBarButtonItems?.first?.accessibilityLabel = "Share Coppermind file"

        // A fixed paper coordinate system keeps the strokes in place when
        // the window changes width. Only the surrounding view scales.
        sheet.backgroundColor = .white
        sheet.layer.cornerRadius = 16
        sheet.clipsToBounds = true
        canvas.overrideUserInterfaceStyle = .light
        canvas.backgroundColor = .white
        canvas.drawingPolicy = .default
        canvas.isScrollEnabled = false
        canvas.tool = PKInkingTool(.pen, color: .black, width: 3)
        canvas.accessibilityLabel = "Drawing"
        picker.addObserver(canvas)
        sheet.addSubview(canvas)

        prompt.text = "Write or sketch with Apple Pencil"
        prompt.textColor = .secondaryLabel
        prompt.font = .preferredFont(forTextStyle: .body)
        prompt.textAlignment = .center
        prompt.overrideUserInterfaceStyle = .light
        prompt.isUserInteractionEnabled = false
        sheet.addSubview(prompt)
        text.backgroundColor = .secondarySystemGroupedBackground
        text.font = .preferredFont(forTextStyle: .body)
        text.adjustsFontForContentSizeCategory = true
        text.textContainerInset = UIEdgeInsets(top: 16, left: 12, bottom: 16, right: 12)
        text.layer.cornerRadius = 16
        text.accessibilityLabel = "Note text"
        text.isScrollEnabled = false
        let label = UILabel()
        label.font = .preferredFont(forTextStyle: .headline)
        label.text = "Text"
        status.font = .preferredFont(forTextStyle: .footnote)
        status.textColor = .secondaryLabel
        status.text = "Only on this iPad"
        status.textAlignment = .right
        let row = UIStackView(arrangedSubviews: [label, status])
        let page = UIStackView(arrangedSubviews: [sheet, row, text])
        page.axis = .vertical
        page.spacing = 12
        page.setCustomSpacing(20, after: sheet)
        page.translatesAutoresizingMaskIntoConstraints = false
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        scroll.contentInsetAdjustmentBehavior = .never
        view.addSubview(scroll)
        scroll.addSubview(page)
        let safe = view.safeAreaLayoutGuide
        let content = scroll.contentLayoutGuide
        pageHeight = sheet.heightAnchor.constraint(equalToConstant: 400)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: safe.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            page.topAnchor.constraint(equalTo: content.topAnchor, constant: 16),
            page.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -32),
            page.centerXAnchor.constraint(equalTo: scroll.frameLayoutGuide.centerXAnchor),
            page.widthAnchor.constraint(lessThanOrEqualToConstant: paperWidth),
            page.widthAnchor.constraint(lessThanOrEqualTo: scroll.frameLayoutGuide.widthAnchor, constant: -32),
            pageHeight, text.heightAnchor.constraint(greaterThanOrEqualToConstant: 156)
        ])
        let width = page.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -32)
        width.priority = .defaultHigh
        width.isActive = true

        do {
            let dir = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            let url = dir.appendingPathComponent("coppermind-quick-note.plist")
            if FileManager.default.fileExists(atPath: url.path) {
                draft = try PropertyListDecoder().decode(Draft.self, from: Data(contentsOf: url))
                canvas.drawing = try PKDrawing(data: draft.drawing)
                text.text = draft.text
            }
            checkpoint = url
        } catch {
            // Never let a blank page overwrite an unreadable checkpoint.
            status.text = "Couldn’t open local note"
            canvas.isUserInteractionEnabled = false
            text.isEditable = false
            navigationItem.rightBarButtonItems = []
            return
        }
        canvas.delegate = self
        text.delegate = self
        prompt.isHidden = !canvas.drawing.strokes.isEmpty
        NotificationCenter.default.addObserver(self, selector: #selector(background),
            name: UIApplication.willResignActiveNotification, object: nil)
    }

    private func item(_ icon: String, _ name: String, _ action: Selector) -> UIBarButtonItem {
        let button = UIBarButtonItem(image: UIImage(systemName: icon), style: .plain, target: self, action: action)
        button.accessibilityLabel = name
        return button
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard sheet.bounds.width > 0, !writing else { return }
        let scale = sheet.bounds.width / paperWidth
        let bounds = canvas.drawing.bounds
        let height = bounds.isNull ? 490 : max(490, bounds.maxY + 96)
        if pageHeight.constant != height * scale { pageHeight.constant = height * scale }
        canvas.bounds = CGRect(x: 0, y: 0, width: paperWidth, height: height)
        canvas.center = CGPoint(x: sheet.bounds.midX, y: pageHeight.constant / 2)
        canvas.transform = CGAffineTransform(scaleX: scale, y: scale)
        prompt.frame = sheet.bounds
        if text.isFirstResponder, let range = text.selectedTextRange {
            let caret = text.caretRect(for: range.end).insetBy(dx: 0, dy: -20)
            scroll.scrollRectToVisible(text.convert(caret, to: scroll), animated: false)
        }
    }

    @objc private func draw() {
        picker.setVisible(true, forFirstResponder: canvas)
        canvas.becomeFirstResponder()
    }

    @objc private func typeText() { text.becomeFirstResponder() }

    @objc private func undoEdit() {
        (text.isFirstResponder ? text.undoManager : canvas.undoManager)?.undo()
    }

    func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
        writing = true
        prompt.isHidden = true
    }

    func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) {
        writing = false
        view.setNeedsLayout()
    }

    func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
        prompt.isHidden = writing || !canvas.drawing.strokes.isEmpty
        draft.drawing = canvas.drawing.dataRepresentation()
        save()
        view.setNeedsLayout()
    }

    func textViewDidChange(_ textView: UITextView) {
        draft.text = textView.text
        save()
        view.setNeedsLayout()
    }

    @objc private func background() {
        guard checkpoint != nil else { return }
        draft.drawing = canvas.drawing.dataRepresentation()
        draft.text = text.text
        save(flush: true)
    }

    // Keep serialization and disk I/O off the Pencil input path. Drain the
    // same queue before dismissal or suspension so an older write can't win.
    private func save(flush: Bool = false) {
        guard let checkpoint else { return }
        revision += 1
        let current = revision
        let write = { [draft] in
            do {
                let data = try PropertyListEncoder().encode(draft)
                try data.write(to: checkpoint, options: .atomic)
                return true
            } catch {
                return false
            }
        }
        if flush {
            showSaveResult(saves.sync(execute: write))
        } else {
            status.text = "Saving…"
            saves.async { [weak self] in
                let saved = write()
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.revision == current else { return }
                    self.showSaveResult(saved)
                }
            }
        }
    }

    private func showSaveResult(_ saved: Bool) {
        saveFailed = !saved
        if saved {
            status.text = "Saved on this iPad"
            status.textColor = .secondaryLabel
        } else {
            status.text = "Couldn’t save. Share a copy."
            status.textColor = .systemRed
        }
    }

    @objc private func close() {
        background()
        guard saveFailed else {
            dismiss(animated: true)
            return
        }
        let alert = UIAlertController(title: "This note has unsaved changes",
            message: "Keep editing to share a copy or try saving again.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Keep editing", style: .cancel))
        alert.addAction(UIAlertAction(title: "Leave without saving", style: .destructive) { [weak self] _ in
            self?.dismiss(animated: true)
        })
        present(alert, animated: true)
    }

    @objc private func share(_ sender: UIBarButtonItem) {
        guard let encode else { return }
        let drawing = canvas.drawing
        var ink: Snapshot.Ink?
        if !drawing.strokes.isEmpty {
            let rect = drawing.bounds.insetBy(dx: -8, dy: -8).integral
            guard rect.width * rect.height <= 4_000_000 else {
                exportFailed()
                return
            }
            var preview: Data?
            canvas.traitCollection.performAsCurrent {
                preview = drawing.image(from: rect, scale: 2).pngData()
            }
            guard let png = preview else {
                exportFailed()
                return
            }
            ink = Snapshot.Ink(drawing: drawing.dataRepresentation(), png: png,
                bounds: [rect.minX, rect.minY, rect.width, rect.height])
        }
        let snapshot = Snapshot(id: draft.id, text: text.text, ink: ink)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let file = directory.appendingPathComponent("Quick note.cpr")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(snapshot)
            let success = data.withUnsafeBytes { raw -> Bool in
                guard let bytes = raw.bindMemory(to: UInt8.self).baseAddress else { return false }
                return file.path.withCString { encode(bytes, data.count, $0) }
            }
            guard success else { throw CocoaError(.fileWriteUnknown) }
            let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            share.popoverPresentationController?.barButtonItem = sender
            share.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: directory) }
            present(share, animated: true)
        } catch {
            try? FileManager.default.removeItem(at: directory)
            exportFailed()
        }
    }

    private func exportFailed() {
        let alert = UIAlertController(title: "Couldn’t export this note", message: "Check the drawing size and available storage.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        present(alert, animated: true)
    }
}
