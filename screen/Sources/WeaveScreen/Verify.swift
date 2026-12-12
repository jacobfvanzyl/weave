import CoreMedia
import CoreVideo
import Foundation
import ScreenCore
import VideoToolbox

/// `verify <file>`: decodes a stream `capture --out` wrote, from exactly what WebCodecs would be
/// given: the FORMAT's codec string and description (the `hvcC` or `avcC` record), and each
/// FRAME's access unit as it is. A decoder built from the description alone proves the
/// description and the sample format are right.
enum Verify {
    static func run(path: String) -> Exit {
        guard let data = FileManager.default.contents(atPath: path) else {
            log("could not read \(path)")
            return .failure
        }
        let report = inspect(data)
        printJSON(report.json)
        return report.problems.isEmpty ? .ok : .failure
    }

    /// In-memory entry point for generated, offscreen codec fixtures.
    static func inspect(_ data: Data) -> Report {
        var report = Report()
        let frames: [Wire.Parsed]
        do {
            frames = try Wire.parse(data)
        } catch {
            report.problems.append("the file doesn't parse as frames: \(error)")
            frames = (try? Wire.parse(data.prefix(upTo: truncationPoint(data)))) ?? []
        }

        var decoder: Decoder?
        var lastTimestamp: UInt64?
        var awaitingKeyframe = true
        for frame in frames {
            switch frame.kind {
            case Wire.Kind.format.rawValue:
                report.formats += 1
                guard let format = try? JSONDecoder().decode(Wire.Format.self, from: frame.payload) else {
                    report.problems.append("a FORMAT isn't the expected JSON")
                    continue
                }
                report.codecs.insert(format.codec)
                decoder?.finish(into: &report)
                do {
                    decoder = try Decoder(format: format, report: &report)
                } catch {
                    report.problems.append("no decoder for \(format.codec) \(format.width)x\(format.height): \(error)")
                    decoder = nil
                }
                awaitingKeyframe = true
            case Wire.Kind.frame.rawValue:
                report.frames += 1
                guard let video = try? Wire.parseVideo(frame.payload) else {
                    report.problems.append("a FRAME shorter than its header")
                    continue
                }
                if video.keyframe { report.keyframes += 1 }
                report.bytes += video.accessUnit.count
                if let last = lastTimestamp, video.timestampMicros <= last {
                    report.problems.append("timestamp \(video.timestampMicros) after \(last) doesn't go forward")
                }
                if report.firstTimestamp == nil { report.firstTimestamp = video.timestampMicros }
                lastTimestamp = video.timestampMicros
                report.lastTimestamp = video.timestampMicros
                if Wire.nalUnits(video.accessUnit, lengthSize: decoder?.nalLengthSize ?? 4) == nil {
                    report.problems.append("frame \(report.frames)'s NAL unit lengths don't add up to the access unit")
                }
                guard let decoder else {
                    report.problems.append("frame \(report.frames) came before any FORMAT")
                    continue
                }
                if awaitingKeyframe, !video.keyframe {
                    report.problems.append("frame \(report.frames) after a FORMAT isn't a keyframe")
                }
                if video.keyframe { awaitingKeyframe = false }
                decoder.decode(video, into: &report)
            case Wire.Kind.event.rawValue:
                if let object = try? JSONSerialization.jsonObject(with: frame.payload) as? [String: Any], let type = object["type"] as? String {
                    report.events[type, default: 0] += 1
                    if type == "error", let message = object["message"] as? String { report.problems.append("error event: \(message)") }
                } else {
                    report.problems.append("an EVENT isn't JSON with a type")
                }
            default:
                report.unknownKinds += 1
            }
        }
        decoder?.finish(into: &report)
        if report.frames == 0 { report.problems.append("no frames") }
        if report.decoded < report.frames { report.problems.append("\(report.frames - report.decoded) of \(report.frames) frames didn't decode") }

        return report
    }

    /// Where the last whole frame ends, for a file cut short.
    static func truncationPoint(_ data: Data) -> Int {
        let bytes = [UInt8](data)
        var offset = 0
        while bytes.count - offset >= Wire.headerLength {
            let length = Int(bytes[offset + 1]) << 24 | Int(bytes[offset + 2]) << 16 | Int(bytes[offset + 3]) << 8 | Int(bytes[offset + 4])
            guard bytes.count - offset - Wire.headerLength >= length else { break }
            offset += Wire.headerLength + length
        }
        return offset
    }

    struct Report {
        var frames = 0
        var keyframes = 0
        var formats = 0
        var decoded = 0
        var decodeErrors = 0
        var bytes = 0
        var unknownKinds = 0
        var codecs: Set<String> = []
        var events: [String: Int] = [:]
        var firstFrame: [String: Any]?
        var colour: [String: String]?
        var firstTimestamp: UInt64?
        var lastTimestamp: UInt64?
        var problems: [String] = []

        var json: [String: Any] {
            var out: [String: Any] = [
                "frames": frames, "keyframes": keyframes, "formats": formats, "decoded": decoded,
                "decodeErrors": decodeErrors, "bytes": bytes, "codecs": codecs.sorted(), "events": events,
                "problems": problems, "ok": problems.isEmpty,
            ]
            if unknownKinds > 0 { out["unknownKinds"] = unknownKinds }
            if let firstFrame { out["firstFrame"] = firstFrame }
            // What VideoToolbox's decoder tags its output with. It reports an sRGB transfer in the
            // bitstream as ITU_R_709_2; `ffprobe` on the same stream shows iec61966-2-1.
            if let colour { out["decodedColourTags"] = colour }
            if let first = firstTimestamp, let last = lastTimestamp { out["durationMs"] = Double(last - first) / 1000 }
            return out
        }
    }

    /// A VideoToolbox decoder made from a FORMAT, as WebCodecs' `configure({codec, description})`.
    final class Decoder {
        let session: VTDecompressionSession
        let description: CMVideoFormatDescription
        let nalLengthSize: Int
        let format: Wire.Format

        enum Failure: Error { case description, codec(String), formatDescription(OSStatus), session(OSStatus) }

        init(format: Wire.Format, report: inout Report) throws {
            self.format = format
            guard let record = Data(base64Encoded: format.description) else { throw Failure.description }
            let isHEVC = format.codec.hasPrefix("hvc1") || format.codec.hasPrefix("hev1")
            // The codec string must be the one the record gives.
            let derived = isHEVC ? CodecString.hevc(hvcC: record) : CodecString.avc(avcC: record)
            if derived != format.codec {
                report.problems.append("FORMAT says \(format.codec), its description gives \(derived ?? "nothing")")
            }
            guard isHEVC || format.codec.hasPrefix("avc1") else { throw Failure.codec(format.codec) }
            nalLengthSize = (isHEVC ? CodecString.nalLengthSize(hvcC: record) : CodecString.nalLengthSize(avcC: record)) ?? 4

            let atoms: [String: Any] = [isHEVC ? "hvcC" : "avcC": record]
            let extensions: [CFString: Any] = [kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms: atoms]
            var made: CMVideoFormatDescription?
            let status = CMVideoFormatDescriptionCreate(
                allocator: nil, codecType: isHEVC ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
                width: Int32(format.width), height: Int32(format.height), extensions: extensions as CFDictionary,
                formatDescriptionOut: &made)
            guard status == noErr, let made else { throw Failure.formatDescription(status) }
            description = made

            var session: VTDecompressionSession?
            let created = VTDecompressionSessionCreate(
                allocator: nil, formatDescription: made, decoderSpecification: nil, imageBufferAttributes: nil,
                outputCallback: nil, decompressionSessionOut: &session)
            guard created == noErr, let session else { throw Failure.session(created) }
            self.session = session
        }

        func decode(_ video: Wire.Video, into report: inout Report) {
            var block: CMBlockBuffer?
            let length = video.accessUnit.count
            guard CMBlockBufferCreateWithMemoryBlock(
                allocator: nil, memoryBlock: nil, blockLength: length, blockAllocator: nil, customBlockSource: nil,
                offsetToData: 0, dataLength: length, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr,
                let block
            else { report.decodeErrors += 1; return }
            _ = video.accessUnit.withUnsafeBytes { raw in
                CMBlockBufferReplaceDataBytes(with: raw.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: length)
            }
            var timing = CMSampleTimingInfo(duration: .invalid,
                                            presentationTimeStamp: CMTime(value: CMTimeValue(video.timestampMicros), timescale: 1_000_000),
                                            decodeTimeStamp: .invalid)
            var size = length
            var sample: CMSampleBuffer?
            guard CMSampleBufferCreateReady(
                allocator: nil, dataBuffer: block, formatDescription: description, sampleCount: 1, sampleTimingEntryCount: 1,
                sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr,
                let sample
            else { report.decodeErrors += 1; return }

            // Synchronous: the handler runs before the call returns.
            final class Result: @unchecked Sendable { var status: OSStatus = noErr; var image: CVImageBuffer? }
            let result = Result()
            let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { status, _, image, _, _ in
                result.status = status
                result.image = image
            }
            guard status == noErr, result.status == noErr, let image = result.image else {
                report.decodeErrors += 1
                if report.decodeErrors <= 3 {
                    report.problems.append("frame \(report.frames) didn't decode (\(status), \(result.status))")
                }
                return
            }
            report.decoded += 1
            if report.firstFrame == nil {
                report.firstFrame = [
                    "width": CVPixelBufferGetWidth(image), "height": CVPixelBufferGetHeight(image),
                    "keyframe": video.keyframe,
                ]
                var colour: [String: String] = [:]
                for (key, name) in [(kCVImageBufferColorPrimariesKey, "primaries"), (kCVImageBufferTransferFunctionKey, "transfer"),
                                    (kCVImageBufferYCbCrMatrixKey, "matrix")] {
                    if let value = CVBufferCopyAttachment(image, key, nil) { colour[name] = "\(value)" }
                }
                let extensions = CMFormatDescriptionGetExtensions(description) as? [String: Any] ?? [:]
                if let full = extensions[kCMFormatDescriptionExtension_FullRangeVideo as String] { colour["fullRange"] = "\(full)" }
                report.colour = colour
            }
        }

        func finish(into report: inout Report) {
            VTDecompressionSessionWaitForAsynchronousFrames(session)
            VTDecompressionSessionInvalidate(session)
        }
    }
}
