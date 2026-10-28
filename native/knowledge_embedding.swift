import Foundation

// The ONNX Runtime bridge is intentionally declared as a tiny C ABI in
// embedding_ort.h. Production Rust sends token IDs from the official
// tokenizers crate through the embed_tokens operation. The text/tokenize
// operations remain useful for a standalone helper probe and do not require
// Python, Node, or an online tokenizer service.
private typealias OrtSessionHandle = OpaquePointer

@_silgen_name("oneomi_ort_create")
private func oneomi_ort_create(
    _ modelPath: UnsafePointer<CChar>?,
    _ outSession: UnsafeMutablePointer<OrtSessionHandle?>?,
    _ errorBuffer: UnsafeMutablePointer<CChar>?,
    _ errorBufferSize: UInt
) -> Int32

@_silgen_name("oneomi_ort_embed")
private func oneomi_ort_embed(
    _ session: OrtSessionHandle?,
    _ inputIds: UnsafePointer<Int64>?,
    _ attentionMask: UnsafePointer<Int64>?,
    _ tokenTypeIds: UnsafePointer<Int64>?,
    _ batchSize: UInt,
    _ sequenceLength: UInt,
    _ outputVectors: UnsafeMutablePointer<Float>?,
    _ outputDimension: UInt,
    _ errorBuffer: UnsafeMutablePointer<CChar>?,
    _ errorBufferSize: UInt
) -> Int32

@_silgen_name("oneomi_ort_destroy")
private func oneomi_ort_destroy(_ session: OrtSessionHandle?)

private let modelId = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
private let modelRevision = "e8f8c211226b894fcb81acc59f3b34ba3efd5f42"
private let modelLicense = "Apache-2.0"
private let runtimeVersion = "onnxruntime-1.20.1"
private let embeddingDimension = 384
private let maxSequenceLength = 256
private let maxBatchSize = 64
private let errorBufferSize = 4096

private struct VocabularyEntry {
    let id: Int64
    let score: Float
}

private struct TokenizedText {
    let ids: [Int64]
    let truncated: Bool
}

private enum EmbeddingError: LocalizedError {
    case invalidTokenizer(String)
    case invalidRequest(String)
    case runtime(String)

    var errorDescription: String? {
        switch self {
        case let .invalidTokenizer(message), let .invalidRequest(message), let .runtime(message):
            return message
        }
    }
}

/// A small Unigram tokenizer compatible with this model's tokenizer.json.
///
/// The tokenizer file contains the complete 250k-entry vocabulary and the
/// model uses a SentencePiece-style Unigram Viterbi pass.  Implementing that
/// pass here avoids a second native dependency.  It deliberately mirrors the
/// model's configured pre-tokenizer: whitespace split followed by Metaspace
/// (U+2581) with a leading space.
private final class UnigramTokenizer {
    private let vocabulary: [String: VocabularyEntry]
    private let maximumTokenScalarCount: Int
    private let unknownId: Int64

    init(url: URL) throws {
        let data: Data
        do {
            data = try Data(contentsOf: url, options: [.mappedIfSafe])
        } catch {
            throw EmbeddingError.invalidTokenizer("unable to read tokenizer: \(error.localizedDescription)")
        }

        let rootObject: Any
        do {
            rootObject = try JSONSerialization.jsonObject(with: data, options: [])
        } catch {
            throw EmbeddingError.invalidTokenizer("tokenizer.json is not valid JSON: \(error.localizedDescription)")
        }
        guard let root = rootObject as? [String: Any],
              let model = root["model"] as? [String: Any],
              let vocab = model["vocab"] as? [[Any]],
              let unknownId = model["unk_id"] as? NSNumber else {
            throw EmbeddingError.invalidTokenizer("tokenizer.json has no Unigram vocabulary")
        }

        var maximumLength = 1
        for item in vocab {
            guard item.count >= 2,
                  let token = item[0] as? String,
                  let score = item[1] as? NSNumber else {
                throw EmbeddingError.invalidTokenizer("tokenizer vocabulary contains an invalid entry")
            }
            let tokenLength = token.unicodeScalars.count
            guard tokenLength > 0 else { continue }
            maximumLength = max(maximumLength, tokenLength)
        }

        // The ids are part of the tokenizer contract and are the ordered
        // vocabulary indices in this tokenizer.json.
        var entries: [String: VocabularyEntry] = [:]
        entries.reserveCapacity(vocab.count)
        for (index, item) in vocab.enumerated() {
            guard item.count >= 2,
                  let token = item[0] as? String,
                  let score = item[1] as? NSNumber else { continue }
            entries[token] = VocabularyEntry(id: Int64(index), score: score.floatValue)
        }
        guard entries["<unk>"] != nil else {
            throw EmbeddingError.invalidTokenizer("tokenizer vocabulary has no <unk> token")
        }
        self.vocabulary = entries
        self.maximumTokenScalarCount = maximumLength
        self.unknownId = unknownId.int64Value
    }

    func encode(_ text: String) -> TokenizedText {
        // The model's precompiled normalizer performs compatibility
        // normalization without lower-casing. Foundation provides the same
        // NFKC composition for ordinary text. SentencePiece's precompiled
        // map also drops combining marks immediately following a character
        // that was compatibility-mapped (for example fullwidth A or NBSP),
        // so preserve that small boundary before applying Foundation's map.
        var compatibilityFiltered = String.UnicodeScalarView()
        var dropCombiningMark = false
        for scalar in text.unicodeScalars {
            let scalarText = String(scalar)
            let mappedScalarText = scalarText.precomposedStringWithCompatibilityMapping
            let compatibilityMapped = mappedScalarText != scalarText
            let category = scalar.properties.generalCategory
            let combiningMark = category == .nonspacingMark || category == .spacingMark || category == .enclosingMark
            if combiningMark && dropCombiningMark {
                continue
            }
            compatibilityFiltered.append(scalar)
            dropCombiningMark = compatibilityMapped
        }
        let normalized = String(compatibilityFiltered).precomposedStringWithCompatibilityMapping
        var pieces: [UInt32] = []
        pieces.reserveCapacity(normalized.unicodeScalars.count + 1)
        var hasPiece = false
        var atPieceStart = true
        for scalar in normalized.unicodeScalars {
            if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                atPieceStart = true
                continue
            }
            if atPieceStart {
                pieces.append(0x2581) // Metaspace replacement character.
                hasPiece = true
                atPieceStart = false
            }
            pieces.append(scalar.value)
        }
        if !hasPiece {
            // WhitespaceSplit drops an empty input before Metaspace runs.
            return TokenizedText(ids: [0, 2], truncated: false)
        }

        let tokenIds = viterbi(pieceScalars: pieces)
        let availableTokenCount = maxSequenceLength - 2
        let truncated = tokenIds.count > availableTokenCount
        let body = truncated ? Array(tokenIds.prefix(availableTokenCount)) : tokenIds
        return TokenizedText(ids: [0] + body + [2], truncated: truncated)
    }

    private func viterbi(pieceScalars: [UInt32]) -> [Int64] {
        guard !pieceScalars.isEmpty else { return [] }
        let count = pieceScalars.count
        let impossible = -Float.greatestFiniteMagnitude
        var scores = [Float](repeating: impossible, count: count + 1)
        var previousPosition = [Int](repeating: -1, count: count + 1)
        var previousId = [Int64](repeating: unknownId, count: count + 1)
        scores[0] = 0

        for position in 0..<count where scores[position] != impossible {
            var candidateScalars: [UnicodeScalar] = []
            candidateScalars.reserveCapacity(maximumTokenScalarCount)
            var found = false
            let maximumLength = min(maximumTokenScalarCount, count - position)
            for length in 1...maximumLength {
                guard let scalar = UnicodeScalar(pieceScalars[position + length - 1]) else { continue }
                candidateScalars.append(scalar)
                let candidate = String(String.UnicodeScalarView(candidateScalars))
                guard let entry = vocabulary[candidate] else { continue }
                found = true
                let next = position + length
                let score = scores[position] + entry.score
                if score > scores[next] {
                    scores[next] = score
                    previousPosition[next] = position
                    previousId[next] = entry.id
                }
            }

            // SentencePiece's unknown token consumes one Unicode scalar.  It
            // is a real model token and keeps arbitrary user text usable.
            if !found && position + 1 <= count {
                let next = position + 1
                let score = scores[position]
                if score > scores[next] {
                    scores[next] = score
                    previousPosition[next] = position
                    previousId[next] = unknownId
                }
            }
        }

        var result: [Int64] = []
        var position = count
        while position > 0, previousPosition[position] >= 0 {
            result.append(previousId[position])
            position = previousPosition[position]
        }
        if position != 0 {
            return [unknownId]
        }
        return result.reversed()
    }
}

private final class EmbeddingService {
    private let tokenizerURL: URL
    private var tokenizer: UnigramTokenizer?
    private let session: OrtSessionHandle

    init(modelURL: URL, tokenizerURL: URL) throws {
        self.tokenizerURL = tokenizerURL
        tokenizer = nil
        var handle: OrtSessionHandle?
        var error = [CChar](repeating: 0, count: errorBufferSize)
        let result = modelURL.path.withCString { modelPath in
            error.withUnsafeMutableBufferPointer { errorPointer in
                withUnsafeMutablePointer(to: &handle) { handlePointer in
                    oneomi_ort_create(modelPath, handlePointer, errorPointer.baseAddress, UInt(errorBufferSize))
                }
            }
        }
        guard result == 0, let handle else {
            let message = String(cString: error)
            throw EmbeddingError.runtime(message.isEmpty ? "unable to create ONNX Runtime session" : message)
        }
        session = handle
    }

    deinit {
        oneomi_ort_destroy(session)
    }

    func embed(texts: [String]) throws -> (vectors: [[Float]], truncated: [Bool]) {
        guard !texts.isEmpty else { return ([], []) }
        guard texts.count <= maxBatchSize else {
            throw EmbeddingError.invalidRequest("at most \(maxBatchSize) texts can be embedded per request")
        }

        if tokenizer == nil {
            tokenizer = try UnigramTokenizer(url: tokenizerURL)
        }
        let encoded = texts.map { tokenizer!.encode($0) }
        let result = try embedTokenArrays(
            inputIds: encoded.map(\.ids),
            attentionMasks: encoded.map { item in
                item.ids.map { _ in Int64(1) }
            },
            tokenTypeIds: encoded.map { item in
                item.ids.map { _ in Int64(0) }
            }
        )
        return (result, encoded.map(\.truncated))
    }

    func tokenize(texts: [String]) throws -> [TokenizedText] {
        guard texts.count <= maxBatchSize else {
            throw EmbeddingError.invalidRequest("at most \(maxBatchSize) texts can be tokenized per request")
        }
        if tokenizer == nil {
            tokenizer = try UnigramTokenizer(url: tokenizerURL)
        }
        return texts.map { tokenizer!.encode($0) }
    }

    func embedTokens(
        inputIds: [[Int64]],
        attentionMasks: [[Int64]],
        tokenTypeIds: [[Int64]]
    ) throws -> [[Float]] {
        guard !inputIds.isEmpty,
              inputIds.count == attentionMasks.count,
              inputIds.count == tokenTypeIds.count else {
            throw EmbeddingError.invalidRequest("embed_tokens arrays must have the same non-zero batch size")
        }
        guard inputIds.allSatisfy({ $0.count == maxSequenceLength }),
              attentionMasks.allSatisfy({ $0.count == maxSequenceLength }),
              tokenTypeIds.allSatisfy({ $0.count == maxSequenceLength }) else {
            throw EmbeddingError.invalidRequest("embed_tokens arrays must use sequence length \(maxSequenceLength)")
        }
        return try embedTokenArrays(
            inputIds: inputIds,
            attentionMasks: attentionMasks,
            tokenTypeIds: tokenTypeIds
        )
    }

    private func embedTokenArrays(
        inputIds: [[Int64]],
        attentionMasks: [[Int64]],
        tokenTypeIds: [[Int64]]
    ) throws -> [[Float]] {
        guard inputIds.count <= maxBatchSize else {
            throw EmbeddingError.invalidRequest("at most \(maxBatchSize) texts can be embedded per request")
        }
        let batchSize = inputIds.count
        let elementCount = batchSize * maxSequenceLength
        var flatInputIds = [Int64](repeating: 1, count: elementCount) // <pad>
        var flatAttentionMask = [Int64](repeating: 0, count: elementCount)
        var flatTokenTypeIds = [Int64](repeating: 0, count: elementCount)
        for (batch, item) in inputIds.enumerated() {
            let offset = batch * maxSequenceLength
            for (index, id) in item.enumerated() where index < maxSequenceLength {
                flatInputIds[offset + index] = id
                flatAttentionMask[offset + index] = attentionMasks[batch][index]
                flatTokenTypeIds[offset + index] = tokenTypeIds[batch][index]
            }
        }

        var vectors = [Float](repeating: 0, count: batchSize * embeddingDimension)
        var error = [CChar](repeating: 0, count: errorBufferSize)
        let result = flatInputIds.withUnsafeBufferPointer { ids in
            flatAttentionMask.withUnsafeBufferPointer { mask in
                flatTokenTypeIds.withUnsafeBufferPointer { types in
                    vectors.withUnsafeMutableBufferPointer { output in
                        error.withUnsafeMutableBufferPointer { errorPointer in
                            oneomi_ort_embed(
                                session,
                                ids.baseAddress,
                                mask.baseAddress,
                                types.baseAddress,
                                UInt(batchSize),
                                UInt(maxSequenceLength),
                                output.baseAddress,
                                UInt(embeddingDimension),
                                errorPointer.baseAddress,
                                UInt(errorBufferSize)
                            )
                        }
                    }
                }
            }
        }
        guard result == 0 else {
            let message = String(cString: error)
            throw EmbeddingError.runtime(message.isEmpty ? "ONNX Runtime embedding failed" : message)
        }
        let output = (0..<batchSize).map { batch in
            Array(vectors[(batch * embeddingDimension)..<((batch + 1) * embeddingDimension)])
        }
        return output
    }
}

private func jsonLine(_ object: [String: Any]) {
    do {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    } catch {
        let fallback = "{\"ok\":false,\"error\":\"unable to encode response\"}\n"
        FileHandle.standardOutput.write(Data(fallback.utf8))
    }
}

private func failureResponse(_ error: Error) -> [String: Any] {
    ["ok": false, "error": error.localizedDescription]
}

private func parseArguments() throws -> (modelURL: URL, tokenizerURL: URL) {
    var modelPath: String?
    var tokenizerPath: String?
    var index = 1
    while index < CommandLine.arguments.count {
        switch CommandLine.arguments[index] {
        case "--model":
            index += 1
            guard index < CommandLine.arguments.count else {
                throw EmbeddingError.invalidRequest("--model requires a path")
            }
            modelPath = CommandLine.arguments[index]
        case "--tokenizer":
            index += 1
            guard index < CommandLine.arguments.count else {
                throw EmbeddingError.invalidRequest("--tokenizer requires a path")
            }
            tokenizerPath = CommandLine.arguments[index]
        case "--help", "-h":
            print("usage: oneomi-embedding --model MODEL.onnx --tokenizer tokenizer.json")
            Foundation.exit(0)
        default:
            throw EmbeddingError.invalidRequest("unknown argument '\(CommandLine.arguments[index])'")
        }
        index += 1
    }
    guard let modelPath, let tokenizerPath else {
        throw EmbeddingError.invalidRequest("--model and --tokenizer are required")
    }
    return (URL(fileURLWithPath: modelPath), URL(fileURLWithPath: tokenizerPath))
}

private func parseIntMatrix(_ object: [String: Any], key: String) throws -> [[Int64]] {
    guard let rows = object[key] as? [Any] else {
        throw EmbeddingError.invalidRequest("embed_tokens requires a \(key) array")
    }
    return try rows.enumerated().map { rowIndex, value in
        guard let values = value as? [Any] else {
            throw EmbeddingError.invalidRequest("\(key)[\(rowIndex)] must be an array")
        }
        return try values.enumerated().map { columnIndex, value -> Int64 in
            guard let number = value as? NSNumber else {
                throw EmbeddingError.invalidRequest("\(key)[\(rowIndex)][\(columnIndex)] must be an integer")
            }
            return number.int64Value
        }
    }
}

private func run() throws {
    let paths = try parseArguments()
    let service = try EmbeddingService(modelURL: paths.modelURL, tokenizerURL: paths.tokenizerURL)

    while let line = readLine() {
        if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
        do {
            guard line.utf8.count <= 4 * 1024 * 1024 else {
                throw EmbeddingError.invalidRequest("request exceeds 4194304 UTF-8 bytes")
            }
            guard let data = line.data(using: .utf8),
                  let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw EmbeddingError.invalidRequest("request must be a JSON object")
            }
            let operation = object["op"] as? String ?? "embed_texts"
            if operation == "status" {
                jsonLine([
                    "ok": true,
                    "available": true,
                    "model": [
                        "id": modelId,
                        "revision": modelRevision,
                        "license": modelLicense,
                        "dimension": embeddingDimension,
                        "max_sequence_length": maxSequenceLength,
                        "runtime": runtimeVersion,
                        "quantization": "qint8_arm64",
                    ],
                ])
                continue
            }
            if operation == "tokenize" {
                guard let rawTexts = object["texts"] as? [Any] else {
                    throw EmbeddingError.invalidRequest("tokenize requires a texts array")
                }
                let texts = try rawTexts.enumerated().map { index, value -> String in
                    guard let text = value as? String else {
                        throw EmbeddingError.invalidRequest("texts[\(index)] must be a string")
                    }
                    return text
                }
                let tokenized = try service.tokenize(texts: texts)
                jsonLine([
                    "ok": true,
                    "ids": tokenized.map(\.ids),
                    "truncated": tokenized.map(\.truncated),
                ])
                continue
            }
            if operation == "embed_tokens" {
                let inputIds = try parseIntMatrix(object, key: "input_ids")
                let attentionMasks = try parseIntMatrix(object, key: "attention_mask")
                let tokenTypeIds = try parseIntMatrix(object, key: "token_type_ids")
                let started = DispatchTime.now().uptimeNanoseconds
                let vectors = try service.embedTokens(
                    inputIds: inputIds,
                    attentionMasks: attentionMasks,
                    tokenTypeIds: tokenTypeIds
                )
                let elapsedMilliseconds = Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000.0
                jsonLine([
                    "ok": true,
                    "vectors": vectors,
                    "truncated": [Bool](repeating: false, count: vectors.count),
                    "dimension": embeddingDimension,
                    "elapsed_ms": elapsedMilliseconds,
                    "model_revision": modelRevision,
                ])
                continue
            }
            guard operation == "embed_texts" else {
                throw EmbeddingError.invalidRequest("unsupported operation '\(operation)'")
            }
            guard let rawTexts = object["texts"] as? [Any] else {
                throw EmbeddingError.invalidRequest("embed_texts requires a texts array")
            }
            let texts = try rawTexts.enumerated().map { index, value -> String in
                guard let text = value as? String else {
                    throw EmbeddingError.invalidRequest("texts[\(index)] must be a string")
                }
                return text
            }
            let started = DispatchTime.now().uptimeNanoseconds
            let result = try service.embed(texts: texts)
            let elapsedMilliseconds = Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000.0
            jsonLine([
                "ok": true,
                "vectors": result.vectors,
                "truncated": result.truncated,
                "dimension": embeddingDimension,
                "elapsed_ms": elapsedMilliseconds,
                "model_revision": modelRevision,
            ])
        } catch {
            jsonLine(failureResponse(error))
        }
    }
}

do {
    try run()
} catch {
    FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
    Foundation.exit(1)
}
