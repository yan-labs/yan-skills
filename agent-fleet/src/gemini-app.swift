// Gemini.app 1.153 (zh-Hans). Keep UI operations scoped to one window and one
// selected task. Never search conversations by title or walk their contents.
import Cocoa
import ApplicationServices

typealias Element = AXUIElement
func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("Gemini: " + message + "\n").utf8))
    exit(1)
}
func check(_ yes: Bool, _ message: String) { if !yes { fail(message) } }
func attr(_ e: Element, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(e, key as CFString, &value) == .success else { return nil }
    return value
}
func str(_ e: Element, _ key: String) -> String { attr(e, key) as? String ?? "" }
func role(_ e: Element) -> String { str(e, "AXRole") }
func id(_ e: Element) -> String { str(e, "AXIdentifier") }
func label(_ e: Element) -> String { str(e, "AXDescription") }
func selected(_ e: Element) -> Bool { attr(e, "AXSelected") as? Bool == true }
func editableTextArea(_ e: Element) -> Bool {
    guard role(e) == "AXTextArea" else { return false }
    var settable: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(e, "AXValue" as CFString, &settable) == .success && settable.boolValue
}
func children(_ e: Element) -> [Element] { attr(e, "AXChildren") as? [Element] ?? [] }
func tree(_ e: Element, _ depth: Int = 20) -> [Element] {
    guard depth > 0 else { return [] }
    if role(e) == "AXOutline" { return [e] }
    return [e] + children(e).flatMap { tree($0, depth - 1) }
}
func one(_ list: [Element], _ name: String) -> Element {
    guard list.count == 1 else { fail("无法唯一定位" + name) }
    return list[0]
}
func press(_ e: Element) {
    check(AXUIElementPerformAction(e, "AXPress" as CFString) == .success, "操作未确认，不重复操作")
}
// AppKit menu actions can block until the menu is closed. Inspect the actual
// menu under the same control instead of inferring success from the AX return.
func openMenu(_ e: Element, _ action: String) {
    AXUIElementSetMessagingTimeout(e, 0.5)
    _ = AXUIElementPerformAction(e, action as CFString)
}
func until(_ name: String, timeout: TimeInterval = 10, _ predicate: () -> Bool) {
    let end = Date().addingTimeInterval(timeout)
    repeat {
        if predicate() { return }
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
    } while Date() < end
    fail(name + "未确认")
}
func emit(_ object: [String: Any]) {
    print(String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self))
}
struct Request: Decodable {
    let action: String
    let mount: String
    let marker: String
    let cid: String?
    let prompt: String?
}
let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.bundleURL?.path == "/Applications/Gemini.app" }) else { fail("应用未运行") }
let ax = AXUIElementCreateApplication(app.processIdentifier)
func window() -> Element {
    let windows = attr(ax, "AXWindows") as? [Element] ?? []
    let w = one(windows, "主窗口")
    check(str(w,"AXSubrole") == "AXStandardWindow" && id(w) != "open-panel", "主窗口被遮挡")
    return w
}
let prefix = "sidebar.conversation.c_"
let folder = URL(fileURLWithPath: request.mount).lastPathComponent
struct View {
    let nodes: [Element]
    init() { nodes = tree(window()) }
    var buttons: [Element] { nodes.filter { role($0) == "AXButton" } }
    // Only inspect row identifiers. Do not open or read old chats.
    func sidebar(all: Bool = false) -> [Element] {
        let outline = one(nodes.filter { role($0) == "AXOutline" }, "侧栏")
        guard let rows = attr(outline, all ? "AXRows" : "AXVisibleRows") as? [Element] else { fail("侧栏不可读") }
        return rows.flatMap(children).flatMap(children).filter { role($0) == "AXButton" && id($0).hasPrefix(prefix) }
    }
    var rows: [Element] { sidebar() }
    var headings: [String] { nodes.filter { role($0) == "AXHeading" }.map(label) }
    // Gemini also exposes progress labels such as “正在深入思考” as AXHeading.
    var lastSubmission: String? { headings.last { $0.hasPrefix(request.marker + "。") } }
    var busy: Bool { buttons.contains { id($0) == "stop_button" || label($0).hasPrefix("停止回答") } }
    var sheet: [Element] { nodes.filter { role($0) == "AXSheet" } }
    var box: Element { one(nodes.filter(editableTextArea), "任务输入框") }
    func button(_ name: String) -> Element {
        one(buttons.filter { !id($0).hasPrefix(prefix) && label($0) == name }, name)
    }
    var model: Element { one(buttons.filter { id($0) == "tab_stop_model_selector" }, "模型菜单") }
    func empty() {
        check(sheet.isEmpty && !busy && str(box, "AXValue").isEmpty, "存在弹窗、回答或草稿")
    }
    func fresh() {
        check(selected(button("发起新对话")) && rows.allSatisfy { !selected($0) } && headings.isEmpty, "未处于空白新对话")
        check(selected(button("任务")) && label(box) == "分配任务", "未处于任务模式")
    }
    func selectedTask(_ cid: String) -> Element? {
        let active = rows.filter(selected)
        guard active.count == 1, id(active[0]) == cid else { return nil }
        return active[0]
    }
    func owned(_ cid: String) -> Element {
        guard let row = selectedTask(cid), headings.first?.hasPrefix(request.marker + "。") == true else {
            fail("创建编号或首条标记不符")
        }
        return row
    }
    func mounted() {
        check(buttons.contains { label($0) == folder && str($0, "AXHelp") == folder }, "工作目录不符")
    }
    func target() {
        if let cid = request.cid { _ = owned(cid) } else { fresh() }
        mounted()
        check(sheet.isEmpty && !busy, "存在弹窗或仍在作答")
    }
}
func prepare() {
    var v = View()
    v.empty()
    press(v.button("发起新对话"))
    until("空白对话") { View().buttons.contains { label($0) == "发起新对话" && selected($0) } }
    v = View()
    if !selected(v.button("任务")) { press(v.button("任务")) }
    until("任务模式") { View().buttons.contains { id($0) == "chat-input-mode-assign" && selected($0) } }
    v = View()
    v.fresh()
    v.empty()
    if v.buttons.contains(where: { label($0) == folder && str($0,"AXHelp") == folder }) { return }
    openMenu(v.button("文件夹"), "AXPress")
    func matches() -> [Element] {
        View().nodes.filter {
            guard role($0) == "AXMenuItem", !str($0, "AXValue").isEmpty else { return false }
            let path = (str($0, "AXValue") as NSString).expandingTildeInPath
            return URL(fileURLWithPath: path).resolvingSymlinksInPath().path == request.mount
        }
    }
    until("已关联目录") { matches().count == 1 }
    press(one(matches(), "已关联目录"))
    until("选定目录") { View().buttons.contains { label($0) == folder && str($0, "AXHelp") == folder } }
}
func selectCarbon() {
    if request.cid == nil { prepare() }
    // After a task finishes, the composer can be replaced while the model
    // menu opens. Reacquire the live control and retry only opening a closed menu.
    var opened: Date?
    var option: Element?
    until("Carbon 选项") {
        let v = View()
        v.target()
        v.empty()
        let selector = v.model
        guard attr(selector, "AXEnabled") as? Bool == true else { return false }
        // For a new chat the popover is a child of the selector. For a
        // follow-up it belongs to the split view instead. Stay in this window.
        let menus = v.nodes.filter { role($0) == "AXPopover" }
        if menus.isEmpty {
            if opened == nil || Date().timeIntervalSince(opened!) > 2 {
                press(selector)
                opened = Date()
            }
            return false
        }
        let options = tree(one(menus, "模型菜单")).filter { role($0) == "AXButton" }
        guard options.contains(where: { label($0).hasSuffix(" Neon") || label($0).hasSuffix(" Hydrogen") }) else { return false }
        let choices = options.filter {
            (label($0) == "Carbon" || label($0).hasSuffix(" Carbon")) && attr($0,"AXEnabled") as? Bool == true
        }
        guard !choices.isEmpty else { return false }
        option = one(choices, "Carbon")
        return true
    }
    guard let carbon = option else { fail("未能选择 Carbon") }
    press(carbon)
    until("Carbon 回读") {
        let current = View()
        return label(current.model) == "Carbon，选择模型" && !current.nodes.contains { role($0) == "AXPopover" }
    }
    let ready = View()
    ready.target()
    emit(["model": label(ready.model)])
}
func send() {
    guard let prompt = request.prompt, prompt.hasPrefix(request.marker + "。") else { fail("缺少任务标记") }
    let before = View()
    before.target()
    before.empty()
    check(label(before.model) == "Carbon，选择模型", "模型已变化")
    let previous = Set(before.rows.map(id))
    check(AXUIElementSetAttributeValue(before.box, "AXValue" as CFString, prompt as CFString) == .success, "无法写入任务")
    until("发送按钮") { View().buttons.contains { id($0) == "send_button" && attr($0,"AXEnabled") as? Bool == true } }
    let v = View()
    v.target()
    let button = one(v.buttons.filter { id($0) == "send_button" && label($0) == "提交" }, "提交")
    check(str(v.box,"AXValue") == prompt && label(v.model) == "Carbon，选择模型", "发送前内容或模型变化")
    press(button)
    var created = ""
    // The first task can take longer than ordinary controls to appear in the
    // sidebar. Wait for this exact turn, never press submit a second time.
    until("本单对话编号", timeout: 75) {
        let now = View()
        guard let row = now.rows.first(where: selected), now.lastSubmission == prompt else { return false }
        let key = id(row)
        guard request.cid.map({ $0 == key }) ?? !previous.contains(key) else { return false }
        _ = now.owned(key)
        created = key
        return true
    }
    emit(["cid": created, "model": "carbon"])
}
func observe() {
    guard let cid = request.cid else { fail("缺少创建编号") }
    let v = View()
    // Never read headings or response text from another selected chat.
    guard v.selectedTask(cid) != nil else { emit(["unavailable": true]); return }
    _ = v.owned(cid)
    check(v.sheet.isEmpty, "任务出现确认弹窗")
    if v.busy { emit(["busy": true]); return }
    guard let index = v.nodes.lastIndex(where: { role($0) == "AXHeading" && label($0).hasPrefix(request.marker + "。") }) else { fail("未找到本单回答") }
    // Gemini's research view exposes its Markdown answer as a read-only text area.
    let body = v.nodes[(index+1)...].filter {
        role($0) == "AXStaticText" || (role($0) == "AXTextArea" && !editableTextArea($0))
    }.map { str($0,"AXValue") }.joined(separator:"\n")
    let after = View()
    guard after.selectedTask(cid) != nil else { emit(["unavailable": true]); return }
    _ = after.owned(cid)
    emit(["busy": false, "text": body])
}
func removeTask() {
    guard let cid = request.cid, cid.hasPrefix(prefix) else { fail("没有创建凭证") }
    var v = View()
    guard v.selectedTask(cid) != nil else { emit(["unavailable": true]); return }
    _ = v.owned(cid)
    if v.busy {
        // The worker can be stopped while Gemini is still answering.
        press(one(v.buttons.filter { id($0) == "stop_button" }, "停止本单回答"))
        until("停止本单回答") { !View().busy }
        v = View()
    }
    let row = v.owned(cid)
    // Stopping a task restores the submitted prompt in the composer. A
    // partial match is never sufficient to discard a draft.
    let draft = str(v.box, "AXValue")
    check(v.sheet.isEmpty && !v.busy &&
          (draft.isEmpty || (draft.hasPrefix(request.marker + "。") && draft == v.lastSubmission)),
          "存在弹窗、回答或其他草稿")
    guard let parent = attr(row, "AXParent") else { fail("侧栏行不可用") }
    let cell = parent as! Element
    func menus() -> [Element] { children(cell).filter { role($0) == "AXMenu" && id($0) == cid } }
    check(menus().isEmpty, "已有菜单打开")
    openMenu(row, "AXShowMenu")
    until("本行菜单") { menus().count == 1 }
    let menu = one(menus(), "本行菜单")
    _ = View().owned(cid)
    press(one(children(menu).filter { role($0) == "AXMenuItem" && str($0,"AXTitle") == "删除" }, "删除项"))
    until("删除确认框") { View().sheet.count == 1 }
    let dialog = View()
    _ = dialog.owned(cid)
    let sheet = tree(one(dialog.sheet, "删除确认框"))
    check(sheet.contains { role($0) == "AXStaticText" && str($0,"AXValue") == "要删除此对话吗？" }, "确认框不匹配")
    press(one(sheet.filter { id($0) == "action-button-1" && label($0) == "删除" }, "删除确认按钮"))
    until("侧栏移除") {
        let now = View()
        return now.sheet.isEmpty && now.buttons.contains { id($0) == "sidebar_header_search" }
            && !now.rows.contains { id($0) == cid } && !now.headings.contains { $0.hasPrefix(request.marker + "。") }
    }
    check(!View().sidebar(all: true).contains { id($0) == cid }, "侧栏仍有对应编号")
    emit(["absent": cid])
}
switch request.action {
case "select": selectCarbon()
case "read":
    let current = View()
    current.target()
    emit(["model": label(current.model)])
case "send": send()
case "observe": observe()
case "delete": removeTask()
default: fail("未知操作")
}
