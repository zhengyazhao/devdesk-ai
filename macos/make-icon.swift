import AppKit
import CoreGraphics
import Foundation

// 零依赖生成 macOS Sequoia/Sonoma 规范的 DevDesk AI 应用图标（AppIcon.iconset）
guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift make-icon.swift <output-iconset-dir> [preview-png]\n", stderr)
    exit(1)
}

let outDir = CommandLine.arguments[1]
let previewPath = CommandLine.arguments.count >= 3 ? CommandLine.arguments[2] : nil
let fm = FileManager.default
try? fm.createDirectory(atPath: outDir, withIntermediateDirectories: true)

func renderIcon(size: Int) -> Data? {
    let s = CGFloat(size)
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    NSGraphicsContext.saveGraphicsState()
    guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
    NSGraphicsContext.current = ctx
    let cg = ctx.cgContext
    cg.setAllowsAntialiasing(true)
    cg.setShouldAntialias(true)
    cg.interpolationQuality = .high

    // 1) 外边距内缩（macOS 规范 ~9.8%），圆角半径 ~22.5%
    let pad = s * 0.098
    let rect = CGRect(x: pad, y: pad, width: s - pad * 2, height: s - pad * 2)
    let corner = rect.width * 0.228
    let rounded = CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)

    // 柔和投影（大尺寸生效）
    if size >= 64 {
        cg.saveGState()
        cg.setShadow(offset: CGSize(width: 0, height: -s * 0.018), blur: s * 0.042, color: NSColor(calibratedRed: 0.04, green: 0.07, blue: 0.16, alpha: 0.42).cgColor)
        cg.setFillColor(NSColor(calibratedRed: 0.08, green: 0.11, blue: 0.19, alpha: 1).cgColor)
        cg.addPath(rounded)
        cg.fillPath()
        cg.restoreGState()
    }

    // 2) 背景深午夜蓝 -> 深靛蓝渐变
    cg.saveGState()
    cg.addPath(rounded)
    cg.clip()

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bgColors = [
        NSColor(calibratedRed: 0.067, green: 0.094, blue: 0.165, alpha: 1.0).cgColor, // #11182a
        NSColor(calibratedRed: 0.118, green: 0.161, blue: 0.298, alpha: 1.0).cgColor, // #1e294c
    ] as CFArray
    if let grad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0]) {
        cg.drawLinearGradient(grad, start: CGPoint(x: rect.minX, y: rect.minY), end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
    }

    // 右上角柔光径向光晕（承托 AI 星芒）
    let glowColors = [
        NSColor(calibratedRed: 0.34, green: 0.44, blue: 0.98, alpha: 0.46).cgColor,
        NSColor(calibratedRed: 0.34, green: 0.44, blue: 0.98, alpha: 0.0).cgColor,
    ] as CFArray
    if let glow = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 1.0]) {
        let center = CGPoint(x: rect.minX + rect.width * 0.72, y: rect.minY + rect.height * 0.74)
        cg.drawRadialGradient(glow, startCenter: center, startRadius: 0, endCenter: center, endRadius: rect.width * 0.48, options: [])
    }

    // 左下角微弱青蓝光晕增加纵深
    let coolColors = [
        NSColor(calibratedRed: 0.05, green: 0.56, blue: 0.88, alpha: 0.20).cgColor,
        NSColor(calibratedRed: 0.05, green: 0.56, blue: 0.88, alpha: 0.0).cgColor,
    ] as CFArray
    if let cool = CGGradient(colorsSpace: colorSpace, colors: coolColors, locations: [0.0, 1.0]) {
        let center = CGPoint(x: rect.minX + rect.width * 0.24, y: rect.minY + rect.height * 0.22)
        cg.drawRadialGradient(cool, startCenter: center, startRadius: 0, endCenter: center, endRadius: rect.width * 0.44, options: [])
    }

    // 3) 看板三竖栏（象征「待办 / 进行中 / 完成」，极简几何）
    let w = rect.width
    let h = rect.height
    let bx = rect.minX
    let by = rect.minY

    func drawCard(x: CGFloat, y: CGFloat, cw: CGFloat, ch: CGFloat, color: NSColor) {
        let r = CGRect(x: bx + w * x, y: by + h * y, width: w * cw, height: h * ch)
        let cr = min(r.width, r.height) * 0.28
        let p = CGPath(roundedRect: r, cornerWidth: cr, cornerHeight: cr, transform: nil)
        cg.setFillColor(color.cgColor)
        cg.addPath(p)
        cg.fillPath()
    }

    // 第 1 列（天蓝：钉钉工单）
    drawCard(x: 0.20, y: 0.23, cw: 0.165, ch: 0.36, color: NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.95))
    drawCard(x: 0.20, y: 0.625, cw: 0.165, ch: 0.125, color: NSColor(calibratedRed: 0.56, green: 0.86, blue: 1.0, alpha: 0.55))

    // 第 2 列（纯白：工作台任务）
    drawCard(x: 0.415, y: 0.23, cw: 0.17, ch: 0.48, color: NSColor(calibratedWhite: 1.0, alpha: 0.96))

    // 第 3 列（浅紫/靛蓝：Azure 迭代）
    drawCard(x: 0.635, y: 0.23, cw: 0.165, ch: 0.27, color: NSColor(calibratedRed: 0.58, green: 0.50, blue: 0.98, alpha: 0.92))

    // 4) 右上角亮白 AI 四角星芒（留出与中栏的呼吸间距）
    let sx = bx + w * 0.722
    let sy = by + h * 0.712
    let outer = w * 0.120
    let inner = outer * 0.28
    let star = CGMutablePath()
    star.move(to: CGPoint(x: sx, y: sy + outer))
    star.addQuadCurve(to: CGPoint(x: sx + outer, y: sy), control: CGPoint(x: sx + inner * 0.85, y: sy + inner * 0.85))
    star.addQuadCurve(to: CGPoint(x: sx, y: sy - outer), control: CGPoint(x: sx + inner * 0.85, y: sy - inner * 0.85))
    star.addQuadCurve(to: CGPoint(x: sx - outer, y: sy), control: CGPoint(x: sx - inner * 0.85, y: sy - inner * 0.85))
    star.addQuadCurve(to: CGPoint(x: sx, y: sy + outer), control: CGPoint(x: sx - inner * 0.85, y: sy + inner * 0.85))
    star.closeSubpath()

    cg.saveGState()
    if size >= 64 {
        cg.setShadow(offset: .zero, blur: w * 0.04, color: NSColor(calibratedRed: 0.68, green: 0.78, blue: 1.0, alpha: 0.85).cgColor)
    }
    cg.setFillColor(NSColor.white.cgColor)
    cg.addPath(star)
    cg.fillPath()
    cg.restoreGState()

    // 5) 顶部极细玻璃高光内描边
    let insetRect = rect.insetBy(dx: max(0.5, s * 0.002), dy: max(0.5, s * 0.002))
    let strokePath = CGPath(roundedRect: insetRect, cornerWidth: corner, cornerHeight: corner, transform: nil)
    cg.setStrokeColor(NSColor(calibratedWhite: 1.0, alpha: 0.18).cgColor)
    cg.setLineWidth(max(1.0, s * 0.005))
    cg.addPath(strokePath)
    cg.strokePath()

    cg.restoreGState()
    NSGraphicsContext.restoreGraphicsState()

    return rep.representation(using: .png, properties: [:])
}

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

var cache: [Int: Data] = [:]
for (filename, px) in specs {
    let data: Data
    if let existing = cache[px] {
        data = existing
    } else if let generated = renderIcon(size: px) {
        cache[px] = generated
        data = generated
    } else {
        fputs("Failed to render \(px)px icon\n", stderr)
        exit(1)
    }
    let url = URL(fileURLWithPath: outDir).appendingPathComponent(filename)
    try data.write(to: url)
}

if let previewPath = previewPath, let big = cache[512] ?? renderIcon(size: 512) {
    try big.write(to: URL(fileURLWithPath: previewPath))
}
print("Generated iconset at \(outDir)")
