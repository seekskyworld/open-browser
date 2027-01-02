import AppKit
import SwiftUI

let source = URL(fileURLWithPath: CommandLine.arguments[1])
let iconset = URL(fileURLWithPath: CommandLine.arguments[2])
guard let artwork = NSImage(contentsOf: source)?.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fatalError("Cannot load \(source.path)")
}

// The legacy ICNS carries its own silhouette. Fit the whole logo inside
// an 824 pt tile on the 1024 pt grid, with transparent space on every side.
let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
let outline = RoundedRectangle(cornerRadius: 185, style: .continuous).path(in: tile).cgPath
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        let context = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                                bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let factor = CGFloat(pixels) / 1024
        context.scaleBy(x: factor, y: factor)
        context.addPath(outline)
        context.clip()
        context.interpolationQuality = .high
        context.draw(artwork, in: tile)
        let bitmap = NSBitmapImageRep(cgImage: context.makeImage()!)
        let suffix = scale == 2 ? "@2x" : ""
        let file = iconset.appendingPathComponent("icon_\(size)x\(size)\(suffix).png")
        try bitmap.representation(using: .png, properties: [:])!.write(to: file)
    }
}
