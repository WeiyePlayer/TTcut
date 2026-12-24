import TTNative
import TTcutCore
import XCTest

final class PreprocessingTests: XCTestCase {
  struct Fixture: Decodable {
    struct D2Input: Decodable {
      var width: Int
      var height: Int
      var indices: [Int]
      var values: [Float]
    }
    var blur: [Float]
    var tablenetD2: [D2Input]
    var heatmap: [Float]
    var detections: [[Double]]
  }
  func testOriginalPythonPreprocessingAndHeatmapDecoding() throws {
    let url = Bundle.module.url(
      forResource: "preprocessing", withExtension: "json", subdirectory: "Fixtures")!
    let expected = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    let bytes: [UInt8] = (0..<(64 * 48 * 3)).map { index in
      let x = index / 3 % 64
      let y = index / 192
      let channel = index % 3
      return UInt8((x * 17 + y * 29 + channel * 71) % 256)
    }
    bytes.withUnsafeBufferPointer { pixels in
      var frame = TTFrame(
        bytes: pixels.baseAddress, width: 64, height: 48, stride: 192, index: 0, time: 0)
      var blur = [Float](repeating: 0, count: 3 * 40 * 24)
      XCTAssertEqual(tt_prepare_blurball(&frame, 3, 4, 57, 40, 40, 24, &blur), 0)
      XCTAssertEqual(blur.count, expected.blur.count)
      XCTAssertLessThanOrEqual(zip(blur, expected.blur).map { abs($0 - $1) }.max()!, 1e-6)
    }
    for input in expected.tablenetD2 {
      // The same byte pattern as BGR; the Python reference reversed it to RGB.
      let bytes: [UInt8] = (0..<(input.width * input.height * 3)).map { index in
        let x = index / 3 % input.width
        let y = index / (3 * input.width)
        return UInt8((x * 17 + y * 29 + (index % 3) * 71) % 256)
      }
      let box = TableNetD2.Letterbox(width: input.width, height: input.height)
      var table = [Float](repeating: 0, count: 3 * TableNetD2.inputWidth * TableNetD2.inputHeight)
      bytes.withUnsafeBufferPointer { pixels in
        var frame = TTFrame(
          bytes: pixels.baseAddress, width: Int32(input.width), height: Int32(input.height),
          stride: Int32(input.width * 3), index: 0, time: 0)
        XCTAssertEqual(tt_prepare_tablenet_d2(
          &frame, Int32(box.thumbWidth), Int32(box.thumbHeight), box.scale, box.offsetX, box.offsetY, &table), 0)
      }
      // OpenCV area/linear resampling is the same library on both sides; allow one 8-bit step.
      for (index, value) in zip(input.indices, input.values) {
        XCTAssertEqual(table[index], value, accuracy: 1.0 / 255 / 0.224 + 1e-5, "D2 \(input.width)x\(input.height) at \(index)")
      }
      let close = zip(input.indices, input.values).filter { abs(table[$0] - $1) <= 1e-5 }.count
      XCTAssertGreaterThanOrEqual(Double(close) / Double(input.indices.count), 0.98, "\(input.width)x\(input.height)")
    }
    var output = [TTDetection](repeating: TTDetection(), count: 16)
    let count = tt_decode_heatmap(expected.heatmap, 40, 24, 0.5, 3, 4, 57, 40, &output, 16)
    XCTAssertEqual(Int(count), expected.detections.count)
    for (actual, reference) in zip(output.prefix(Int(max(0, count))), expected.detections) {
      XCTAssertEqual(actual.x, reference[0], accuracy: 1e-5)
      XCTAssertEqual(actual.y, reference[1], accuracy: 1e-5)
      XCTAssertEqual(actual.confidence, reference[2], accuracy: 1e-5)
    }
  }

  func testDecodeHeatmapEdgeCases() {
    var output = [TTDetection](repeating: TTDetection(), count: 16)
    let empty = [Float](repeating: 0.1, count: 40 * 24)
    XCTAssertEqual(tt_decode_heatmap(empty, 40, 24, 0.5, 0, 0, 40, 24, &output, 16), 0)

    var corners = [Float](repeating: 0, count: 40 * 24)
    corners[0] = 0.9
    corners[24 * 40 - 1] = 0.8
    let cornerCount = tt_decode_heatmap(corners, 40, 24, 0.5, 0, 0, 40, 24, &output, 16)
    XCTAssertEqual(cornerCount, 2)
    let scores = output.prefix(Int(cornerCount)).map(\.confidence).sorted()
    XCTAssertEqual(scores[0], 0.8, accuracy: 1e-5)
    XCTAssertEqual(scores[1], 0.9, accuracy: 1e-5)

    var invalid = [Float](repeating: 0, count: 40 * 24)
    invalid[0] = 0.9
    invalid[17] = Float.nan
    XCTAssertEqual(tt_decode_heatmap(invalid, 40, 24, 0.5, 0, 0, 40, 24, &output, 16), 0)
  }
}
