import Foundation
import ImageIO
import Vision
import CoreGraphics
import Darwin

// OneOmi's offline PDF OCR helper.
//
// The executable accepts one PNG path and writes one JSON object to stdout.
// It deliberately has no network or application-specific dependencies: the
// host process owns the temporary image and validates the response before it
// reaches the webview.

struct OCRRect: Codable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct OCRLine: Codable {
    let text: String
    let confidence: Double
    let rect: OCRRect
}

struct OCRResult: Codable {
    let version: Int
    let width: Int
    let height: Int
    let lines: [OCRLine]
}

func fail(_ message: String) -> Never {
    let data = Data((message + "\n").utf8)
    FileHandle.standardError.write(data)
    exit(1)
}

guard CommandLine.arguments.count == 2 else {
    fail("usage: oneomi-ocr /path/to/page.png")
}

let imagePath = CommandLine.arguments[1]
let imageURL = URL(fileURLWithPath: imagePath)
guard let source = CGImageSourceCreateWithURL(imageURL as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fail("unable to decode image")
}

let width = image.width
let height = image.height
guard width > 0, height > 0 else {
    fail("image has invalid dimensions")
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = true

// Normalize the page into an 8-bit sRGB bitmap. PDF.js can produce PNGs with
// grayscale, indexed, or embedded-profile color spaces; Vision's internal
// conversion is less reliable for those images on headless macOS processes.
let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
guard let context = CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: width * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fail("unable to normalize image")
}
context.interpolationQuality = .high
context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
guard let normalizedImage = context.makeImage() else {
    fail("unable to normalize image")
}

let handler = VNImageRequestHandler(cgImage: normalizedImage, options: [:])
do {
    try handler.perform([request])
} catch {
    let nsError = error as NSError
    fail("Vision recognition failed (\(nsError.domain) \(nsError.code)): \(nsError.localizedDescription)")
}

let observations = (request.results ?? []).compactMap { observation -> OCRLine? in
    guard let candidate = observation.topCandidates(1).first else { return nil }
    let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }

    // Vision's normalized rectangles use a bottom-left origin. OneOmi's
    // reader uses top-left coordinates so annotations line up with pdf.js.
    let box = observation.boundingBox
    let rect = OCRRect(
        x: Double(box.origin.x),
        y: 1.0 - Double(box.origin.y + box.height),
        width: Double(box.width),
        height: Double(box.height)
    )
    return OCRLine(text: text, confidence: Double(candidate.confidence), rect: rect)
}

// A stable reading order is useful when the result is fed into search or an
// AI question. Sort by the top edge, then the left edge, then text. This is a
// deterministic baseline for multi-column pages; it does not infer columns.
let lines = observations.sorted { lhs, rhs in
    if lhs.rect.y != rhs.rect.y {
        return lhs.rect.y < rhs.rect.y
    }
    if lhs.rect.x != rhs.rect.x {
        return lhs.rect.x < rhs.rect.x
    }
    return lhs.text < rhs.text
}

let result = OCRResult(version: 1, width: width, height: height, lines: lines)
let encoder = JSONEncoder()
encoder.outputFormatting = [.sortedKeys]
do {
    let data = try encoder.encode(result)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
} catch {
    fail("unable to encode OCR result")
}
