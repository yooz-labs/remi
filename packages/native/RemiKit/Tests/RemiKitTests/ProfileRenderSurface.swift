#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit

/// Offscreen SwiftUI renderer for profile visual and accessibility tests (#1789). Supports light,
/// dark and dynamic type sizes without touching `RenderedView.swift` or opening a visible window.
@MainActor final class ProfileRenderSurface {
    struct Element {
        let role: String
        let text: String
        let frame: CGRect
        let isEnabled: Bool
        fileprivate let node: NSObject
    }

    let size: CGSize
    let colorScheme: ColorScheme
    private let host: NSView
    private let window: NSWindow

    init(
        _ view: some View,
        width: CGFloat,
        height: CGFloat? = nil,
        colorScheme: ColorScheme = .light,
        typeSize: DynamicTypeSize = .large
    ) {
        self.colorScheme = colorScheme
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        NSApp.perform(NSSelectorFromString("accessibilitySetValue:forAttribute:"), with: true, with: "AXEnhancedUserInterface")
        let dark = colorScheme == .dark
        let background = dark ? Color(red: 0.11, green: 0.11, blue: 0.12) : Color.white
        let measuredHeight: CGFloat
        if let height {
            measuredHeight = height
        } else {
            let probe = NSHostingView(
                rootView: view
                    .frame(width: width)
                    .fixedSize(horizontal: false, vertical: true)
                    .environment(\.colorScheme, colorScheme)
                    .environment(\.dynamicTypeSize, typeSize)
            )
            probe.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            probe.layoutSubtreeIfNeeded()
            measuredHeight = max(200, min(ceil(probe.fittingSize.height) + 16, 4800))
        }
        let resolvedSize = CGSize(width: width, height: measuredHeight)
        self.size = resolvedSize
        host = NSHostingView(
            rootView: view
                .frame(width: resolvedSize.width, height: resolvedSize.height, alignment: .topLeading)
                .background(background)
                .environment(\.colorScheme, colorScheme)
                .environment(\.dynamicTypeSize, typeSize)
        )
        host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        host.frame = CGRect(origin: .zero, size: resolvedSize)
        window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.setFrameOrigin(CGPoint(x: -12000, y: -12000))
        window.contentView = host
    }

    convenience init(
        _ view: some View,
        size: CGSize,
        colorScheme: ColorScheme = .light,
        typeSize: DynamicTypeSize = .large
    ) {
        self.init(view, width: size.width, height: size.height, colorScheme: colorScheme, typeSize: typeSize)
    }

    func localFrame(of element: Element) -> CGRect {
        window.convertFromScreen(element.frame)
    }

    func close() {
        #expect(!window.isVisible)
        window.contentView = nil
    }

    func settle() async throws {
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(120))
        host.layoutSubtreeIfNeeded()
    }

    private static func value(_ node: NSObject, _ name: String) -> Any? {
        node.responds(to: NSSelectorFromString(name)) ? node.value(forKey: name) : nil
    }

    var elements: [Element] {
        func collect(_ node: NSObject) -> [Element] {
            let label = Self.value(node, "accessibilityLabel") as? String ?? ""
            let title = Self.value(node, "accessibilityTitle") as? String ?? ""
            let value = Self.value(node, "accessibilityValue") as? String ?? ""
            let text = !label.isEmpty ? label : (!title.isEmpty ? title : value)
            let own = Element(
                role: Self.value(node, "accessibilityRole") as? String ?? "",
                text: text,
                frame: Self.value(node, "accessibilityFrame") as? CGRect ?? .zero,
                isEnabled: Self.value(node, "isAccessibilityEnabled") as? Bool ?? true,
                node: node
            )
            let children = Self.value(node, "accessibilityChildren") as? [Any] ?? []
            return [own] + children.compactMap { $0 as? NSObject }.flatMap(collect)
        }
        return collect(host)
    }

    func shows(_ text: String) -> Bool { elements.contains { $0.text.contains(text) } }

    func element(_ text: String, role: NSAccessibility.Role = .button) -> Element? {
        elements.first { $0.text == text && $0.role == role.rawValue }
    }

    func press(_ label: String) async throws {
        try await settle()
        let button = try #require(element(label), "No \(label) in \(elements.map(\.text).filter { !$0.isEmpty })")
        try #require(button.isEnabled, "\(label) is off")
        _ = button.node.perform(NSSelectorFromString("accessibilityPerformPress"))
        try await settle()
    }

    func bitmap() throws -> NSBitmapImageRep {
        let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return bitmap
    }

    /// Sampled foreground pixels inside `frame` (in screen coordinates): dark ink on light, bright ink on dark.
    func foregroundSamples(_ bitmap: NSBitmapImageRep, in frame: CGRect) -> Int {
        let scale = CGFloat(bitmap.pixelsWide) / size.width
        let local = window.convertFromScreen(frame)
        let left = Int(max(0, local.minX) * scale)
        let right = Int(min(size.width, local.maxX) * scale)
        let top = Int(max(0, size.height - local.maxY) * scale)
        let bottom = Int(min(size.height, size.height - local.minY) * scale)
        var count = 0
        for y in stride(from: top, to: bottom, by: 2) {
            for x in stride(from: left, to: right, by: 2) {
                guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
                      color.alphaComponent > 0.5 else { continue }
                if colorScheme == .dark {
                    if max(color.redComponent, color.greenComponent, color.blueComponent) > 0.35 { count += 1 }
                } else {
                    if min(color.redComponent, color.greenComponent, color.blueComponent) < 0.7 { count += 1 }
                }
            }
        }
        return count
    }
}

/// Widths, appearances and PNG output for profile manager render tests (#1789).
enum ProfilePictures {
    enum Width: String, CaseIterable, Sendable {
        case phone, pad, mac
        var points: CGFloat {
            switch self {
            case .phone: 390
            case .pad: 820
            case .mac: 640
            }
        }
    }

    enum Look: String, CaseIterable, Sendable {
        case light, dark, largest
        var colorScheme: ColorScheme { self == .dark ? .dark : .light }
        var typeSize: DynamicTypeSize { self == .largest ? .accessibility5 : .large }
    }

    /// Writes to `REMI_PROFILE_RENDER_DIR`, the local S1b artifact folder when present, or a temporary folder.
    static var directory: URL {
        let manager = FileManager.default
        let url: URL
        if let configured = ProcessInfo.processInfo.environment["REMI_PROFILE_RENDER_DIR"] {
            url = URL(fileURLWithPath: configured, isDirectory: true)
        } else if manager.fileExists(atPath: "/Volumes/S1/yooz/remi/artifacts/session-controls-s1b/pictures") {
            url = URL(fileURLWithPath: "/Volumes/S1/yooz/remi/artifacts/session-controls-s1b/pictures", isDirectory: true)
        } else {
            url = manager.temporaryDirectory.appendingPathComponent("remi-profile-pictures", isDirectory: true)
        }
        try? manager.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    @MainActor static func write(_ view: ProfileRenderSurface, name: String) throws {
        let png = try #require(try view.bitmap().representation(using: .png, properties: [:]))
        let url = directory.appendingPathComponent("\(name).png")
        try png.write(to: url)
    }

    /// The states fixture with check times `minutes` ago, so ages read as they would today.
    static func states(now: Date, minutes: Double = 12) throws -> [ProfileStatusEntry] {
        let time = WireTimestamp.string(from: now.addingTimeInterval(-minutes * 60))
        let data = try FixtureConformanceTests.fixture("profile_status_response_states")
        var object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        let profiles = try #require(object["profiles"] as? [[String: Any]]).map { profile in
            var profile = profile
            profile["harnesses"] = (profile["harnesses"] as? [[String: Any]])?.map { harness in
                var harness = harness
                harness["checkedAt"] = time
                return harness
            }
            return profile
        }
        object["profiles"] = profiles
        return try JSONDecoder().decode(
            ProfileStatusResponseMessage.self,
            from: JSONSerialization.data(withJSONObject: object)
        ).profiles
    }
}
#endif
