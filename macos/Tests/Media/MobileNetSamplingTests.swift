import CryptoKit
import Foundation
import TTNative
import XCTest

/// Fast-mode MobileNetV4 model inputs must match worker/ttcut_worker/mobilenet_sampling.py
/// byte for byte: macos/scripts/make_mobilenet_sampling_fixtures.py records the reference.
final class MobileNetSamplingTests: XCTestCase {
  private func digest(_ values: [Float]) -> String {
    values.withUnsafeBytes { SHA256.hash(data: $0).map { String(format: "%02x", $0) }.joined() }
  }

  func testPreprocessingMatchesPythonDirectNormalization() throws {
    struct Fixture: Decodable {
      var width: Int, height: Int, sha256: String
      var samples: [[Double]]
    }
    let url = Bundle.module.url(
      forResource: "mobilenet-preprocessing", withExtension: "json", subdirectory: "Fixtures")!
    let expected = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    XCTAssertEqual(expected.width, 340)
    XCTAssertEqual(expected.height, 255)
    var bytes = [UInt8](repeating: 0, count: expected.width * expected.height * 3)
    for y in 0..<expected.height {
      for x in 0..<expected.width {
        let offset = (y * expected.width + x) * 3
        bytes[offset] = UInt8((x * 7 + y * 3) % 256)
        bytes[offset + 1] = UInt8((x * 2 + y * 11 + 40) % 256)
        bytes[offset + 2] = UInt8(((x ^ y) * 5) % 256)
      }
    }
    var output = [Float](repeating: 0, count: 3 * 255 * 340)
    let status = bytes.withUnsafeBufferPointer { pixels -> Int32 in
      var frame = TTFrame(
        bytes: pixels.baseAddress, width: Int32(expected.width), height: Int32(expected.height),
        stride: Int32(expected.width * 3), index: 0, time: 0)
      return tt_prepare_mobilenet_v4(&frame, &output)
    }
    XCTAssertEqual(status, 0, String(cString: tt_last_error()))
    for sample in expected.samples {
      XCTAssertEqual(Double(output[Int(sample[0])]), sample[1], "input \(Int(sample[0]))")
    }
    XCTAssertEqual(digest(output), expected.sha256)

    // Invalid geometry must fail strictly.
    let badStatus = bytes.withUnsafeBufferPointer { pixels -> Int32 in
      var frame = TTFrame(
        bytes: pixels.baseAddress, width: 320, height: 240, stride: 320 * 3, index: 0, time: 0)
      return tt_prepare_mobilenet_v4(&frame, &output)
    }
    XCTAssertNotEqual(badStatus, 0)
  }

  func testSampledVideoFramesMatchPythonWorker() throws {
    struct Case: Decodable {
      var path: String, rotation: Int, hdr: Bool, fps: Double
      var view: String?
      var frames: [String]
    }
    struct Fixture: Decodable { var cases: [Case] }
    guard let file = ProcessInfo.processInfo.environment["TTCUT_FAST_SAMPLING_FIXTURE"] else {
      throw XCTSkip("Set TTCUT_FAST_SAMPLING_FIXTURE to a local video digest file")
    }
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: URL(fileURLWithPath: file)))
    for item in fixture.cases {
      let full = item.view == "full_frame"
      let (width, height): (Int32, Int32) = full ? (448, 252) : (340, 255)
      guard
        let reader = tt_reader_open_sampled(
          item.path, Int32(item.rotation), item.hdr ? 1 : 0, item.fps, 6, full ? 1 : 0)
      else { return XCTFail(String(cString: tt_last_error())) }
      defer { tt_reader_close(reader) }
      var actual: [String] = []
      var output = [Float](repeating: 0, count: 3 * Int(width * height))
      var frame = TTFrame()
      while true {
        let status = tt_reader_next(reader, &frame)
        XCTAssertGreaterThanOrEqual(status, 0, String(cString: tt_last_error()))
        if status <= 0 { break }
        XCTAssertEqual(frame.width, width)
        XCTAssertEqual(frame.height, height)
        XCTAssertEqual(frame.time, Double(actual.count) / 6, accuracy: 1e-9)
        XCTAssertEqual(tt_prepare_mobilenet_v4(&frame, &output), 0)
        actual.append(digest(output))
      }
      let name = URL(fileURLWithPath: item.path).lastPathComponent + " " + (item.view ?? "center_4x3")
      XCTAssertEqual(actual.count, item.frames.count, "\(name) frame count")
      let mismatched = zip(actual, item.frames).enumerated().filter { $0.element.0 != $0.element.1 }.map(\.offset)
      XCTAssertTrue(mismatched.isEmpty, "\(name) differs at frames \(mismatched.prefix(10))")
    }
  }
}
