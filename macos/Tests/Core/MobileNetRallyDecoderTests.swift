import XCTest

@testable import TTcutCore

/// Expected values are produced by the source repository's own `recognize`
/// (macos/scripts/make_mobilenet_parity_fixtures.py), the same fixture the
/// Windows Python port is tested against.
final class MobileNetRallyDecoderTests: XCTestCase {
  struct Fixture: Decodable {
    struct Rally: Decodable {
      var start_sec: Double
      var end_sec: Double
      var phases: [SmallPhase]
      var has_serve: Bool
      var has_play: Bool
      var kind: String
      var touches_video_start: Bool
      var touches_video_end: Bool
    }
    struct Case: Decodable {
      var name: String
      var fps: Double
      var duration: Double
      var scores: [[Float]]
      var segments: [SmallPhase]
      var rallies: [Rally]
      var ttcut_segments: [SmallPhase]
      var ttcut_rallies: [SmallRally]
    }
    var cases: [Case]
  }

  static let policyURL = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("resources/models")
    .appendingPathComponent(MobileNetRallyDecoder.policyFilename)

  private func assertPhases(_ actual: [SmallPhase], _ expected: [SmallPhase], _ name: String) {
    XCTAssertEqual(actual.count, expected.count, name)
    for (a, e) in zip(actual, expected) {
      XCTAssertEqual(a.label, e.label, name)
      XCTAssertEqual([a.startFrame, a.endFrame], [e.startFrame, e.endFrame], name)
      XCTAssertEqual([a.startSec, a.endSec, a.durationSec], [e.startSec, e.endSec, e.durationSec], name)
      XCTAssertEqual(a.meanScore == nil, e.meanScore == nil, name)
      if let actualScore = a.meanScore, let expectedScore = e.meanScore {
        // BLAS summation order in the calibration matmul may move the last bits.
        XCTAssertEqual(actualScore, expectedScore, accuracy: 1e-12, name)
      }
    }
  }

  func testMatchesSourceRepositoryRecognize() throws {
    let url = Bundle.module.url(
      forResource: "mobilenet-v5-parity", withExtension: "json", subdirectory: "Fixtures")!
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    let decoder = try MobileNetRallyDecoder(policyURL: Self.policyURL)
    XCTAssertGreaterThanOrEqual(fixture.cases.count, 10)
    for item in fixture.cases {
      let scores = item.scores.map { $0.map(Double.init) }
      let recognized = try decoder.recognize(scores, fps: item.fps)
      assertPhases(recognized.segments, item.segments, item.name)
      XCTAssertEqual(recognized.rallies.count, item.rallies.count, item.name)
      for (actual, expected) in zip(recognized.rallies, item.rallies) {
        XCTAssertEqual([actual.startSec, actual.endSec], [expected.start_sec, expected.end_sec], item.name)
        XCTAssertEqual(actual.kind, expected.kind, item.name)
        XCTAssertEqual(
          [actual.hasServe, actual.hasPlay, actual.touchesVideoStart, actual.touchesVideoEnd],
          [expected.has_serve, expected.has_play, expected.touches_video_start, expected.touches_video_end], item.name)
        assertPhases(actual.phases, expected.phases, item.name)
      }
      let (segments, rallies) = MobileNetRallyDecoder.ttcutRallies(recognized, duration: item.duration)
      assertPhases(segments, item.ttcut_segments, item.name)
      XCTAssertEqual(rallies.map(\.id), item.ttcut_rallies.map(\.id), item.name)
      for (actual, expected) in zip(rallies, item.ttcut_rallies) {
        XCTAssertEqual([actual.startTimeSeconds, actual.endTimeSeconds], [expected.startTimeSeconds, expected.endTimeSeconds], item.name)
        XCTAssertEqual(actual.kind, expected.kind, item.name)
        assertPhases(actual.phases, expected.phases, item.name)
      }
    }
  }

  func testRejectsChangedPolicyBytes() throws {
    let data = try Data(contentsOf: Self.policyURL)
    XCTAssertNoThrow(try MobileNetRallyDecoder(policyData: data))
    var changed = data
    changed.append(0x20)
    XCTAssertThrowsError(try MobileNetRallyDecoder(policyData: changed)) {
      XCTAssertEqual(($0 as? TTError)?.code, "MODEL_RESOURCE_ERROR")
    }
  }

  func testRejectsInvalidScores() throws {
    let decoder = try MobileNetRallyDecoder(policyURL: Self.policyURL)
    XCTAssertThrowsError(try decoder.recognize([], fps: 6))
    XCTAssertThrowsError(try decoder.recognize([[0.5, 0.5, 0.5]], fps: 6))
    XCTAssertThrowsError(try decoder.recognize([[.nan, 0.5, 0.5]], fps: 6))
  }

  func testRoundingAndPairwiseSumMatchPython() {
    XCTAssertEqual(MobileNetRallyDecoder.pyRound(1.5), 2)
    XCTAssertEqual(MobileNetRallyDecoder.pyRound(2.5), 2)
    XCTAssertEqual(MobileNetRallyDecoder.pyRound(0.5 * 6 / 2), 2)
    let values = (0..<300).map { Double($0 % 17) * 0.1 }
    XCTAssertEqual(MobileNetRallyDecoder.pairwiseSum(values[...]), values.reduce(0, +), accuracy: 1e-9)
  }
}
