import XCTest

@testable import TTcutCore

/// Expected values are produced by the frozen handoff reference implementation
/// (macos/scripts/make_mobilenet_parity_fixtures.py), the same fixture the
/// Windows Python port is tested against.
final class MobileNetRallyDecoderTests: XCTestCase {
  struct Fixture: Decodable {
    struct RawRally: Decodable {
      var rally_id: Int
      var start_sec: Double
      var end_sec: Double
      var phases: [SmallPhase]
      var has_serve: Bool
      var has_play: Bool
      var kind: String
      var touches_video_start: Bool
      var touches_video_end: Bool
    }
    struct Clip: Decodable {
      var rally_id: Int
      var kind: String
      var start_sec: Double
      var end_sec: Double
      var play_duration_sec: Double?
    }
    struct Case: Decodable {
      var name: String
      var fps: Double
      var duration: Double
      var scores: [[Float]]
      var labels: [Int]
      var segments: [SmallPhase]
      var raw_rallies: [RawRally]
      var c3_clips: [Clip]
      var export_intervals: [[Double]]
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
      XCTAssertEqual(a.startSec, e.startSec, accuracy: 1e-9, name)
      XCTAssertEqual(a.endSec, e.endSec, accuracy: 1e-9, name)
      XCTAssertEqual(a.durationSec, e.durationSec, accuracy: 1e-9, name)
      XCTAssertEqual(a.meanScore == nil, e.meanScore == nil, name)
      if let actualScore = a.meanScore, let expectedScore = e.meanScore {
        XCTAssertEqual(actualScore, expectedScore, accuracy: 1e-12, name)
      }
    }
  }

  func testMatchesReferenceBalancedViterbiAndC3() throws {
    let url = Bundle.module.url(
      forResource: "mobilenet-v4-parity", withExtension: "json", subdirectory: "Fixtures")!
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    let decoder = try MobileNetRallyDecoder(policyURL: Self.policyURL)
    XCTAssertGreaterThanOrEqual(fixture.cases.count, 10)
    for item in fixture.cases {
      let scores = item.scores.map { $0.map(Double.init) }
      let recognized = try decoder.recognize(scores, fps: item.fps)
      XCTAssertEqual(recognized.labels, item.labels, item.name)
      assertPhases(recognized.segments, item.segments, item.name)
      XCTAssertEqual(recognized.rallies.count, item.raw_rallies.count, item.name)
      for (actual, expected) in zip(recognized.rallies, item.raw_rallies) {
        XCTAssertEqual(actual.rallyID, expected.rally_id, item.name)
        XCTAssertEqual(actual.startSec, expected.start_sec, accuracy: 1e-6, item.name)
        XCTAssertEqual(actual.endSec, expected.end_sec, accuracy: 1e-6, item.name)
        XCTAssertEqual(actual.kind, expected.kind, item.name)
        XCTAssertEqual(
          [actual.hasServe, actual.hasPlay, actual.touchesVideoStart, actual.touchesVideoEnd],
          [expected.has_serve, expected.has_play, expected.touches_video_start, expected.touches_video_end], item.name)
        assertPhases(actual.phases, expected.phases, item.name)
      }
      let clips = MobileNetRallyDecoder.c3Clips(recognized.rallies, duration: item.duration)
      XCTAssertEqual(clips.count, item.c3_clips.count, item.name)
      let (_, rallies) = MobileNetRallyDecoder.ttcutRallies(recognized, duration: item.duration)
      XCTAssertEqual(rallies.count, item.c3_clips.count, item.name)
      for (idx, expected) in item.c3_clips.enumerated() {
        let clip = clips[idx]
        let rally = rallies[idx]
        XCTAssertEqual(clip.rallyID, expected.rally_id, item.name)
        XCTAssertEqual(rally.sourceRallyID, expected.rally_id, item.name)
        XCTAssertEqual(clip.kind, expected.kind, item.name)
        XCTAssertEqual(rally.kind, expected.kind, item.name)
        XCTAssertEqual(clip.startSec, expected.start_sec, accuracy: 1e-6, item.name)
        XCTAssertEqual(clip.endSec, expected.end_sec, accuracy: 1e-6, item.name)
        XCTAssertEqual(rally.defaultClipStartTimeSeconds, expected.start_sec, accuracy: 1e-6, item.name)
        XCTAssertEqual(rally.defaultClipEndTimeSeconds, expected.end_sec, accuracy: 1e-6, item.name)
      }
      let exports = MobileNetRallyDecoder.mergeIntervals(
        rallies.map { ($0.defaultClipStartTimeSeconds, $0.defaultClipEndTimeSeconds) })
      XCTAssertEqual(exports.count, item.export_intervals.count, item.name)
      for (actual, expected) in zip(exports, item.export_intervals) {
        XCTAssertEqual(actual.0, expected[0], accuracy: 1e-6, item.name)
        XCTAssertEqual(actual.1, expected[1], accuracy: 1e-6, item.name)
      }
    }
  }

  func testFullFiveVenueHandoffFixtures() throws {
    guard let dir = ProcessInfo.processInfo.environment["TTCUT_V4_FIXTURES_DIR"] else {
      throw XCTSkip("Set TTCUT_V4_FIXTURES_DIR to verify all 31,802 frames across 5 venues")
    }
    struct VenueFixture: Decodable {
      var duration: Double
      var probs: [[Double]]
      var labels: [Int]
      var raw: [Fixture.RawRally]
      var clips: [Fixture.Clip]
      var export_intervals: [[Double]]
    }
    let decoder = try MobileNetRallyDecoder(policyURL: Self.policyURL)
    var totalFrames = 0
    var totalRaw = 0
    var totalClips = 0
    var totalExports = 0
    for venue in ["joplin", "kaiqiu-purple", "liverpool-league", "njttc", "whu-elite"] {
      let url = URL(fileURLWithPath: dir).appendingPathComponent("\(venue).json")
      let data = try JSONDecoder().decode(VenueFixture.self, from: Data(contentsOf: url))
      let recognized = try decoder.recognize(data.probs, fps: 6.0)
      XCTAssertEqual(recognized.labels, data.labels, "\(venue) labels")
      XCTAssertEqual(recognized.rallies.count, data.raw.count, "\(venue) raw count")
      let (_, rallies) = MobileNetRallyDecoder.ttcutRallies(recognized, duration: data.duration)
      XCTAssertEqual(rallies.count, data.clips.count, "\(venue) C3 clips count")
      for (actual, expected) in zip(rallies, data.clips) {
        XCTAssertEqual(actual.sourceRallyID, expected.rally_id, venue)
        XCTAssertEqual(actual.kind, expected.kind, venue)
        XCTAssertEqual(actual.defaultClipStartTimeSeconds, expected.start_sec, accuracy: 1e-6, venue)
        XCTAssertEqual(actual.defaultClipEndTimeSeconds, expected.end_sec, accuracy: 1e-6, venue)
      }
      let exports = MobileNetRallyDecoder.mergeIntervals(
        rallies.map { ($0.defaultClipStartTimeSeconds, $0.defaultClipEndTimeSeconds) })
      XCTAssertEqual(exports.count, data.export_intervals.count, "\(venue) export count")
      for (actual, expected) in zip(exports, data.export_intervals) {
        XCTAssertEqual(actual.0, expected[0], accuracy: 1e-6, venue)
        XCTAssertEqual(actual.1, expected[1], accuracy: 1e-6, venue)
      }
      totalFrames += data.probs.count
      totalRaw += recognized.rallies.count
      totalClips += rallies.count
      totalExports += exports.count
    }
    XCTAssertEqual(totalFrames, 31_802)
    XCTAssertEqual(totalRaw, 383)
    XCTAssertEqual(totalClips, 333)
    XCTAssertEqual(totalExports, 333)
  }

  func testC3EdgeCasesAndMergeTolerance() throws {
    let decoder = try MobileNetRallyDecoder(policyURL: Self.policyURL)
    let empty = try decoder.recognize([], fps: 6)
    XCTAssertTrue(empty.labels.isEmpty && empty.segments.isEmpty && empty.rallies.isEmpty)

    func phase(_ label: String, _ s: Double, _ e: Double) -> SmallPhase {
      SmallPhase(
        label: label, startFrame: Int((s * 6).rounded()) + 1,
        endFrame: max(Int((s * 6).rounded()) + 1, Int((e * 6).rounded())),
        startSec: s, endSec: e, durationSec: e - s, meanScore: nil)
    }
    func raw(_ id: Int, _ kind: String, _ phases: [SmallPhase]) -> RecognizedRally {
      RecognizedRally(
        rallyID: id, startSec: phases.first!.startSec, endSec: phases.last!.endSec,
        durationSec: phases.last!.endSec - phases.first!.startSec, phases: phases,
        hasServe: phases.contains { $0.label == "serve" },
        hasPlay: phases.contains { $0.label == "play" },
        kind: kind, touchesVideoStart: phases.first!.startSec <= 1e-7, touchesVideoEnd: false)
    }
    let rallies = [
      raw(1, "serve_only", [phase("serve", 1.0, 1.5)]),
      raw(2, "serve_only", [phase("serve", 3.0, 7.0)]),
      // Short serve_and_play (<1.5s play) MUST be dropped, never turned into serve_only.
      raw(3, "serve_and_play", [phase("serve", 10.0, 12.0), phase("play", 12.0, 13.4)]),
      raw(4, "serve_and_play", [phase("serve", 15.0, 19.0), phase("play", 19.0, 20.5)]),
      raw(5, "play_only", [phase("play", 25.0, 26.9)]),
      raw(6, "play_only", [phase("play", 30.0, 32.0)]),
      raw(7, "play_only", [phase("play", 0.2, 2.5)]),
    ]
    let clips = MobileNetRallyDecoder.c3Clips(rallies, duration: 35.0)
    XCTAssertEqual(clips.map(\.rallyID), [1, 2, 4, 6, 7])
    XCTAssertEqual(clips[0].startSec, 1.0, accuracy: 1e-9)
    XCTAssertEqual(clips[0].endSec, 1.7, accuracy: 1e-9)
    XCTAssertEqual(clips[1].startSec, 4.5, accuracy: 1e-9)
    XCTAssertEqual(clips[1].endSec, 7.2, accuracy: 1e-9)
    XCTAssertEqual(clips[2].startSec, 16.5, accuracy: 1e-9)
    XCTAssertEqual(clips[2].endSec, 20.7, accuracy: 1e-9)
    XCTAssertEqual(clips[3].startSec, 29.4, accuracy: 1e-9)
    XCTAssertEqual(clips[3].endSec, 32.2, accuracy: 1e-9)
    XCTAssertEqual(clips[4].startSec, 0.0, accuracy: 1e-9)
    XCTAssertEqual(clips[4].endSec, 2.7, accuracy: 1e-9)

    let merged = MobileNetRallyDecoder.mergeIntervals([(10.0, 12.0), (12.0 + 5e-7, 15.0), (15.001, 18.0), (17.8, 20.0)])
    XCTAssertEqual(merged.count, 2)
    XCTAssertEqual(merged[0].0, 10.0, accuracy: 1e-9)
    XCTAssertEqual(merged[0].1, 15.0, accuracy: 1e-9)
    XCTAssertEqual(merged[1].0, 15.001, accuracy: 1e-9)
    XCTAssertEqual(merged[1].1, 20.0, accuracy: 1e-9)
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
