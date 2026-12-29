import Foundation
import OpenMedKit

private enum DetectError: Error {
    case invalidSpan
    case lineTooLong
}

private func mask(_ text: String, entities: [EntityPrediction]) throws -> String {
    let scalars = text.unicodeScalars
    let count = scalars.count
    let spans = entities.sorted { ($0.start, $0.end) < ($1.start, $1.end) }
    var result = ""
    var cursor = 0
    for span in spans {
        guard span.start >= 0, span.start < span.end, span.end <= count else {
            throw DetectError.invalidSpan
        }
        if span.end <= cursor { continue }
        if span.start > cursor {
            let start = scalars.index(scalars.startIndex, offsetBy: cursor)
            let end = scalars.index(scalars.startIndex, offsetBy: span.start)
            result.unicodeScalars.append(contentsOf: scalars[start..<end])
        }
        if span.start >= cursor { result += "[REDACTED]" }
        cursor = span.end
    }
    let start = scalars.index(scalars.startIndex, offsetBy: cursor)
    result.unicodeScalars.append(contentsOf: scalars[start...])
    return result
}

@main
struct Detect {
    static func main() async {
        do {
            guard CommandLine.arguments.count == 2 else {
                fputs("Usage: detect MODEL_DIRECTORY\n", stderr)
                exit(2)
            }
            let modelURL = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
            let maxTokens = 131_072
            let model = try await OpenMed.load(
                backend: .mlx(modelDirectoryURL: modelURL),
                maxSeqLength: maxTokens,
                allowNetworkAccess: false
            )
            while let line = readLine() {
                // The byte-level BPE cannot produce more tokens than input bytes.
                guard line.utf8.count <= maxTokens else { throw DetectError.lineTooLong }
                let entities = try model.analyzeText(line, confidenceThreshold: 0)
                let output = try mask(line, entities: entities) + "\n"
                FileHandle.standardOutput.write(Data(output.utf8))
            }
        } catch {
            fputs("Detection failed: \(error)\n", stderr)
            exit(1)
        }
    }
}
