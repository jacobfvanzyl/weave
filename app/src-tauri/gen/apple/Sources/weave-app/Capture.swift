// PencilKit owns input and the tool picker. The Tauri core owns the same
// ordered Page, durable revisions and .cpr writer on every device.
import PencilKit
import UIKit

typealias SaveCapture = @convention(c) (UnsafePointer<UInt8>, Int) -> Int64

private struct Cell: Codable, Equatable {
    var id = UUID().uuidString
    var text = ""
    var ink: String?
}

private struct Page: Codable {
    var id = UUID().uuidString
    var revision: Int64 = 0
    var title = ""
    var cells: [Cell] = []
}

private struct Loaded: Decodable {
    let page: Page
    let images: [String: Data]
}

private struct Edit: Encodable {
    var action = "save"
    var page: Page
    let drawings: [String: Data]
    var importing = false
}

private struct Preview: Encodable {
    struct Image: Encodable {
        let png: Data
        let thumbnail: Data
        let bounds: [CGFloat]
        let scale: CGFloat
    }
    var action = "render"
    let id: String
    let key: String
    let render: Image
}

private struct Finish: Encodable {
    var action = "finish"
    let id: String
    let revision: Int64
    let copy: String?
}

// Accessed only on the serial edits queue. An edit never waits for a PNG
// or zip. A second queue handles previews and the final package in order.
private final class Journal {
    let edits = DispatchQueue(label: "com.veezee.weave.notes.edits", qos: .userInitiated)
    let previews = DispatchQueue(label: "com.veezee.weave.notes.previews", qos: .utility)
    private let call: SaveCapture
    private var saved: Page
    private var revision: Int64
    private var stored: Set<String>
    private let id: String
    private var rendered = Set<String>()

    init(page: Page, call: @escaping SaveCapture) {
        self.call = call
        saved = page
        id = page.id
        revision = page.revision
        stored = Set(page.cells.compactMap(\.ink))
    }

    private func send(_ value: some Encodable) -> Int64 {
        guard let data = try? JSONEncoder().encode(value) else { return -1 }
        return data.withUnsafeBytes { raw in
            guard let bytes = raw.bindMemory(to: UInt8.self).baseAddress else { return -1 }
            return call(bytes, data.count)
        }
    }

    func save(_ page: Page, drawings: [String: PKDrawing], importing: Bool = false) -> Int64 {
        if saved.title == page.title && saved.cells == page.cells { return revision }
        var changes: [String: Data] = [:]
        for (key, drawing) in drawings where !stored.contains(key) {
            changes[key] = drawing.dataRepresentation()
        }
        var edit = Edit(page: page, drawings: changes, importing: importing)
        edit.page.revision = revision
        let result = send(edit)
        if result >= 0 {
            saved = page
            revision = result
            stored = Set(drawings.keys)
        }
        return result
    }

    // Rebuild any missing previews after a crash. The store will never apply
    // a render for a discarded drawing to a later version of the same cell.
    func render(_ drawings: [String: PKDrawing]) {
        for (key, drawing) in drawings where !rendered.contains(key) {
            autoreleasepool {
                let rect = drawing.bounds.insetBy(dx: -8, dy: -8).integral
                guard !rect.isNull, !rect.isEmpty else { return }
                let scale = min(2, sqrt(15_000_000 / (rect.width * rect.height)), 16000 / max(rect.width, rect.height))
                let small = min(scale, 180 / max(rect.width, rect.height))
                UITraitCollection(userInterfaceStyle: .light).performAsCurrent {
                    guard let png = drawing.image(from: rect, scale: scale).pngData(),
                          let thumbnail = drawing.image(from: rect, scale: small).pngData() else { return }
                    let image = Preview.Image(png: png, thumbnail: thumbnail,
                        bounds: [rect.minX, rect.minY, rect.width, rect.height], scale: scale)
                    if send(Preview(id: id, key: key, render: image)) >= 0 { rendered.insert(key) }
                }
            }
        }
    }

    func finish(_ revision: Int64, copy: URL?) -> Bool {
        send(Finish(id: id, revision: revision, copy: copy?.path)) >= 0
    }

    // The WVE-301 draft stays untouched. Its stable ID makes imports
    // idempotent, including after the person edits the imported note.
    static func importDraft(_ call: @escaping SaveCapture) {
        struct Draft: Decodable { let id: String, drawing: Data, text: String }
        guard let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
              let data = try? Data(contentsOf: dir.appendingPathComponent("coppermind-quick-note.plist")),
              let draft = try? PropertyListDecoder().decode(Draft.self, from: data),
              let ink = try? PKDrawing(data: draft.drawing) else { return }
        var drawings = [String: PKDrawing]()
        var page = Page(id: draft.id)
        if !ink.strokes.isEmpty {
            drawings["original"] = ink
            page.cells.append(Cell(id: "sketch", ink: "original"))
        }
        if !draft.text.isEmpty { page.cells.append(Cell(id: "text", text: draft.text)) }
        guard !page.cells.isEmpty else { return }
        page.title = "Quick note"
        let journal = Journal(page: Page(id: page.id), call: call)
        if journal.save(page, drawings: drawings, importing: true) == 1 {
            journal.render(drawings)
        }
    }
}

@_cdecl("weave_open_capture")
func openCapture(_ call: @escaping SaveCapture, _ bytes: UnsafePointer<UInt8>?, _ count: Int) {
    guard let bytes else {
        Journal.importDraft(call)
        return
    }
    let data = Data(bytes: bytes, count: count)
    DispatchQueue.main.async {
        guard UIDevice.current.userInterfaceIdiom == .pad,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive }),
              let root = scene.keyWindow?.rootViewController,
              root.presentedViewController == nil else { return }
        do {
            let loaded = try JSONDecoder().decode(Loaded?.self, from: data)
            let page = try CapturePage(loaded: loaded, call: call)
            let navigation = UINavigationController(rootViewController: page)
            navigation.modalPresentationStyle = .fullScreen
            root.present(navigation, animated: true)
        } catch {
            let alert = UIAlertController(title: "Couldn’t read this note", message: "The saved copy hasn’t changed.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default))
            root.present(alert, animated: true)
        }
    }
}

// A fixed paper coordinate system keeps strokes in place when the window
// changes width. Grow only between strokes, leaving room for the next line.
private final class Paper: UIView {
    let canvas = PKCanvasView()
    let prompt = UILabel()
    var writing = false
    private let paperWidth: CGFloat = 900
    private lazy var height = heightAnchor.constraint(equalToConstant: 380)

    init(drawing: PKDrawing) {
        super.init(frame: .zero)
        height.isActive = true
        clipsToBounds = true
        overrideUserInterfaceStyle = .light
        backgroundColor = .white
        layer.cornerRadius = 10
        canvas.backgroundColor = .white
        canvas.drawingPolicy = .pencilOnly
        canvas.isScrollEnabled = false
        canvas.tool = PKInkingTool(.pen, color: .black, width: 3)
        canvas.accessibilityLabel = "Drawing"
        canvas.drawing = drawing
        addSubview(canvas)
        prompt.text = "Tap to type or write with Apple Pencil"
        prompt.font = .preferredFont(forTextStyle: .body)
        prompt.textColor = .secondaryLabel
        prompt.textAlignment = .center
        prompt.numberOfLines = 0
        prompt.isUserInteractionEnabled = false
        prompt.isHidden = !drawing.strokes.isEmpty
        addSubview(prompt)
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0, !writing else { return }
        let scale = bounds.width / paperWidth
        let ink = canvas.drawing.bounds
        let size = ink.isNull ? 490 : max(490, ink.maxY + 160)
        if height.constant != size * scale { height.constant = size * scale }
        canvas.bounds = CGRect(x: 0, y: 0, width: paperWidth, height: size)
        canvas.center = CGPoint(x: bounds.midX, y: height.constant / 2)
        canvas.transform = CGAffineTransform(scaleX: scale, y: scale)
        prompt.frame = CGRect(x: 12, y: 32, width: max(1, bounds.width - 24), height: 60)
    }
}

private final class Block: UIStackView {
    var cell: Cell
    let paper: Paper?
    let text = UITextView()
    let more = UIButton(type: .system)

    init(_ cell: Cell, drawing: PKDrawing?) {
        self.cell = cell
        paper = drawing.map(Paper.init)
        super.init(frame: .zero)
        axis = .horizontal
        alignment = .top
        let content = UIStackView()
        content.axis = .vertical
        if let paper {
            content.addArrangedSubview(paper)
            text.isHidden = cell.text.isEmpty
        }
        text.accessibilityLabel = paper == nil ? "Note text" : "Ink caption"
        text.text = cell.text
        text.font = .preferredFont(forTextStyle: paper == nil ? .body : .subheadline)
        text.adjustsFontForContentSizeCategory = true
        text.backgroundColor = .clear
        text.isScrollEnabled = false
        text.textContainerInset = UIEdgeInsets(top: 10, left: 0, bottom: 10, right: 0)
        let minimum = text.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        minimum.priority = .defaultHigh // A hidden caption collapses completely.
        minimum.isActive = true
        content.addArrangedSubview(text)
        more.setImage(UIImage(systemName: "ellipsis"), for: .normal)
        more.accessibilityLabel = "Cell actions"
        more.tintColor = .tertiaryLabel
        more.showsMenuAsPrimaryAction = true
        more.widthAnchor.constraint(equalToConstant: 44).isActive = true
        more.heightAnchor.constraint(equalToConstant: 44).isActive = true
        addArrangedSubview(content)
        addArrangedSubview(more)
    }

    required init(coder: NSCoder) { fatalError("Programmatic view") }
}

private final class CapturePage: UIViewController, PKCanvasViewDelegate, UITextViewDelegate {
    private let journal: Journal
    private var page: Page
    private var blocks: [Block] = []
    private weak var active: Block?
    private let heading = UITextField()
    private let scroll = UIScrollView()
    private let stack = UIStackView()
    private let picker = PKToolPicker()
    private let status = UILabel()
    private var generation = 0
    private var pending: DispatchWorkItem?
    private var finishing = false

    init(loaded: Loaded?, call: @escaping SaveCapture) throws {
        page = loaded?.page ?? Page()
        journal = Journal(page: page, call: call)
        super.init(nibName: nil, bundle: nil)
        for cell in page.cells {
            var drawing: PKDrawing?
            if let key = cell.ink {
                guard let data = loaded?.images[key] else { throw CocoaError(.fileReadCorruptFile) }
                drawing = try PKDrawing(data: data)
            }
            blocks.append(Block(cell, drawing: drawing))
        }
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.font = .preferredFont(forTextStyle: .footnote)
        status.textColor = .secondaryLabel
        status.text = "Only on this iPad"
        navigationItem.titleView = status
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(close))
        navigationItem.rightBarButtonItems = [
            UIBarButtonItem(barButtonSystemItem: .action, target: self, action: #selector(share)),
            item("keyboard", "Type", #selector(typeText)),
            item("pencil.tip", "Drawing tools", #selector(draw)),
            item("arrow.uturn.backward", "Undo", #selector(undoEdit))
        ]
        navigationItem.rightBarButtonItems?.first?.accessibilityLabel = "Share Coppermind file"
        heading.text = page.title
        heading.placeholder = "Title"
        heading.accessibilityLabel = "Note title"
        heading.font = .preferredFont(forTextStyle: .title1)
        heading.adjustsFontForContentSizeCategory = true
        heading.addTarget(self, action: #selector(changed), for: .editingChanged)
        heading.addTarget(self, action: #selector(typeText), for: .editingDidEndOnExit)
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        scroll.contentInsetAdjustmentBehavior = .never
        view.addSubview(scroll)
        scroll.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        let content = scroll.contentLayoutGuide
        let width = stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -32)
        width.priority = .defaultHigh
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: safe.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -64),
            stack.centerXAnchor.constraint(equalTo: scroll.frameLayoutGuide.centerXAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 944),
            stack.widthAnchor.constraint(lessThanOrEqualTo: scroll.frameLayoutGuide.widthAnchor, constant: -32), width
        ])
        for b in blocks { connect(b) }
        arrange()
        NotificationCenter.default.addObserver(self, selector: #selector(background),
            name: UIApplication.willResignActiveNotification, object: nil)
    }

    private func item(_ icon: String, _ name: String, _ action: Selector) -> UIBarButtonItem {
        let button = UIBarButtonItem(image: UIImage(systemName: icon), style: .plain, target: self, action: action)
        button.accessibilityLabel = name
        return button
    }

    private func connect(_ b: Block) {
        b.text.delegate = self
        guard let canvas = b.paper?.canvas else { return }
        picker.addObserver(canvas)
        canvas.delegate = self
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapPage))
        tap.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        canvas.addGestureRecognizer(tap)
    }

    // Keep existing canvases and text views alive when moving cells.
    private func arrange() {
        for child in stack.arrangedSubviews { child.removeFromSuperview() }
        stack.addArrangedSubview(heading)
        if blocks.last?.paper == nil {
            let blank = Block(Cell(), drawing: PKDrawing())
            connect(blank)
            blocks.append(blank)
        }
        for index in 0...blocks.count {
            let add = UIButton(type: .system)
            add.setImage(UIImage(systemName: "plus.circle", withConfiguration: UIImage.SymbolConfiguration(textStyle: .footnote)), for: .normal)
            add.tintColor = .tertiaryLabel
            add.accessibilityLabel = "Insert cell"
            add.contentHorizontalAlignment = .right
            add.heightAnchor.constraint(equalToConstant: 32).isActive = true
            add.showsMenuAsPrimaryAction = true
            add.menu = UIMenu(children: [
                UIAction(title: "Text", image: UIImage(systemName: "text.alignleft")) { [weak self] _ in self?.insert(index, ink: false) },
                UIAction(title: "Ink", image: UIImage(systemName: "pencil.tip")) { [weak self] _ in self?.insert(index, ink: true) }
            ])
            stack.addArrangedSubview(add)
            guard index < blocks.count else { break }
            let b = blocks[index]
            stack.addArrangedSubview(b)
            b.more.menu = menu(index, b)
        }
    }

    private func menu(_ i: Int, _ b: Block) -> UIMenu {
        var actions = [UIAction]()
        if b.paper == nil {
            actions.append(UIAction(title: "Split at cursor") { [weak self] _ in self?.split(i) })
        } else {
            actions.append(UIAction(title: "Edit caption") { [weak b] _ in
                b?.text.isHidden = false
                b?.text.becomeFirstResponder()
            })
        }
        actions.append(UIAction(title: "Insert text below") { [weak self] _ in self?.insert(i + 1, ink: false) })
        actions.append(UIAction(title: "Insert ink below") { [weak self] _ in self?.insert(i + 1, ink: true) })
        actions.append(UIAction(title: "Duplicate") { [weak self] _ in self?.duplicate(i) })
        if i > 0 { actions.append(UIAction(title: "Move up") { [weak self] _ in self?.move(i, -1) }) }
        if i + 1 < blocks.count { actions.append(UIAction(title: "Move down") { [weak self] _ in self?.move(i, 1) }) }
        actions.append(UIAction(title: "Delete", attributes: .destructive) { [weak self] _ in self?.remove(i) })
        return UIMenu(children: actions)
    }

    private func remove(_ index: Int) {
        let block = blocks.remove(at: index)
        if let canvas = block.paper?.canvas { picker.removeObserver(canvas) }
        arrange()
        changed()
    }

    private func insert(_ index: Int, ink: Bool, text: String = "") {
        let block = Block(Cell(text: text), drawing: ink ? PKDrawing() : nil)
        connect(block)
        blocks.insert(block, at: index)
        arrange()
        active = block
        if ink {
            draw()
            view.layoutIfNeeded()
            let top = CGRect(x: 0, y: 0, width: block.bounds.width, height: 140)
            scroll.scrollRectToVisible(block.convert(top, to: scroll), animated: true)
        } else {
            block.text.becomeFirstResponder()
        }
        changed()
    }

    private func duplicate(_ index: Int) {
        let b = blocks[index]
        var cell = b.cell
        cell.id = UUID().uuidString
        cell.text = b.text.text
        let copy = Block(cell, drawing: b.paper?.canvas.drawing)
        connect(copy)
        blocks.insert(copy, at: index + 1)
        arrange()
        changed()
    }

    private func move(_ index: Int, _ delta: Int) {
        blocks.swapAt(index, index + delta)
        arrange()
        changed()
    }

    private func split(_ index: Int) {
        let text = blocks[index].text
        let source = text.text as NSString
        let at = text.selectedRange.location
        guard at > 0, at < source.length else { return }
        text.text = source.substring(to: at)
        insert(index + 1, ink: false, text: source.substring(from: at))
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let text = active?.text, text.isFirstResponder, let range = text.selectedTextRange else { return }
        let caret = text.caretRect(for: range.end).insetBy(dx: 0, dy: -20)
        scroll.scrollRectToVisible(text.convert(caret, to: scroll), animated: false)
    }

    @objc private func tapPage(_ tap: UITapGestureRecognizer) {
        guard let i = blocks.firstIndex(where: { $0.paper?.canvas === tap.view }) else { return }
        active = blocks[i]
        if blocks[i].cell.ink == nil { typeText() } else { draw() }
    }

    @objc private func draw() {
        guard let b = active?.paper == nil ? blocks.last : active, let canvas = b.paper?.canvas else { return }
        active = b
        picker.setVisible(true, forFirstResponder: canvas)
        canvas.becomeFirstResponder()
    }

    @objc private func typeText() {
        if let active, active.paper == nil {
            active.text.becomeFirstResponder()
            return
        }
        let i = blocks.firstIndex(where: { $0 === active }) ?? (blocks.count - 1)
        if let canvas = blocks[i].paper?.canvas, blocks[i].cell.ink == nil {
            picker.removeObserver(canvas)
            blocks.remove(at: i)
            insert(i, ink: false)
        } else { insert(i + 1, ink: false) }
    }

    @objc private func undoEdit() {
        if heading.isFirstResponder { heading.undoManager?.undo() }
        else if active?.text.isFirstResponder == true { active?.text.undoManager?.undo() }
        else { active?.paper?.canvas.undoManager?.undo() }
    }

    func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
        active = blocks.first { $0.paper?.canvas === canvasView }
        active?.paper?.writing = true
        active?.paper?.prompt.isHidden = true
        draw()
    }

    func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) {
        guard let paper = blocks.first(where: { $0.paper?.canvas === canvasView })?.paper else { return }
        paper.writing = false
        paper.prompt.isHidden = !canvasView.drawing.strokes.isEmpty
        paper.setNeedsLayout()
    }

    func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
        guard let b = blocks.first(where: { $0.paper?.canvas === canvasView }) else { return }
        b.cell.ink = canvasView.drawing.strokes.isEmpty ? nil : UUID().uuidString
        b.paper?.prompt.isHidden = b.paper?.writing == true || b.cell.ink != nil
        b.paper?.setNeedsLayout()
        changed()
    }

    func textViewDidBeginEditing(_ textView: UITextView) {
        active = blocks.first { $0.text === textView }
    }

    func textViewDidChange(_ textView: UITextView) {
        changed()
        view.setNeedsLayout()
    }

    private func snapshot() -> (Page, [String: PKDrawing]) {
        page.title = heading.text ?? ""
        var drawings = [String: PKDrawing]()
        page.cells = blocks.compactMap { b in
            var cell = b.cell
            cell.text = b.text.text
            if let key = cell.ink, let paper = b.paper { drawings[key] = paper.canvas.drawing }
            if b.paper != nil && cell.ink == nil && cell.text.isEmpty { return nil }
            return cell
        }
        return (page, drawings)
    }

    @objc private func changed() {
        guard !finishing else { return }
        generation += 1
        let current = generation
        let (snapshot, drawings) = snapshot()
        status.text = "Saving…"
        pending?.cancel()
        journal.edits.async { [weak self, journal] in
            let revision = journal.save(snapshot, drawings: drawings)
            DispatchQueue.main.async { [weak self] in
                guard let self, self.generation == current else { return }
                self.result(revision)
                guard revision > 0 else { return }
                let render = DispatchWorkItem { journal.render(drawings) }
                self.pending = render
                journal.previews.asyncAfter(deadline: .now() + 0.7, execute: render)
            }
        }
    }

    private func result(_ revision: Int64) {
        status.text = revision < 0 ? "Couldn’t save. Try again." : revision == 0 ? "Only on this iPad" : "Saved on this iPad"
        status.textColor = revision < 0 ? .systemRed : .secondaryLabel
        status.sizeToFit()
    }

    @objc private func background() {
        guard !finishing else { return }
        generation += 1
        let (snapshot, drawings) = snapshot()
        result(journal.edits.sync { journal.save(snapshot, drawings: drawings) })
    }

    @objc private func close() { finish(nil) }
    @objc private func share(_ sender: UIBarButtonItem) { finish(sender) }

    private func finish(_ sender: UIBarButtonItem?) {
        guard !finishing else { return }
        view.endEditing(true)
        generation += 1
        pending?.cancel()
        finishing = true
        view.isUserInteractionEnabled = false
        status.text = "Saving…"
        let (snapshot, drawings) = snapshot()
        let file = sender.map { _ in FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".cpr") }
        journal.edits.async { [weak self, journal] in
            let revision = journal.save(snapshot, drawings: drawings)
            journal.previews.async {
                if revision > 0 { journal.render(drawings) }
                let packaged = revision > 0 && journal.finish(revision, copy: file)
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.finishing = false
                    self.view.isUserInteractionEnabled = true
                    self.result(revision)
                    if revision < 0 { return }
                    if let file, let sender, packaged {
                        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
                        share.popoverPresentationController?.barButtonItem = sender
                        share.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: file) }
                        self.present(share, animated: true)
                    } else if revision > 0 && !packaged {
                        let alert = UIAlertController(title: "Saved on this iPad", message: "Couldn’t create a .cpr file. Check the drawing size and available storage.", preferredStyle: .alert)
                        alert.addAction(UIAlertAction(title: "Keep editing", style: .cancel))
                        alert.addAction(UIAlertAction(title: "Close", style: .default) { [weak self] _ in self?.dismiss(animated: true) })
                        self.present(alert, animated: true)
                    } else if sender == nil { self.dismiss(animated: true) }
                }
            }
        }
    }
}
