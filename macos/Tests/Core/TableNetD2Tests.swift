import Foundation
import XCTest

@testable import TTcutCore

/// Mirrors `worker/tests/test_tablenet_d2.py`: same fixtures, same boundaries.
final class TableNetD2Tests: XCTestCase {
  struct Replay: Decodable {
    var w: Int
    var h: Int
    var frames: [TableNetD2.Prediction]
  }

  static let replay: [String: (view: String, reason: String, votes: Int, calibration: String?, consistent: Int)] = [
    "47EcLS0FMkI_0015-0100": ("center_4x3", "table_inside_crop", 12, nil, 10),
    "MLDauPVCITM_0015-0100": ("center_4x3", "table_inside_crop", 12, nil, 10),
    "YDQV4vt5Buk_0015-0100": ("center_4x3", "table_inside_crop", 12, nil, 12),
    "b5__kr_challenge_opposite_corner_186.77-188.34__14764f98": ("full_frame", "table_too_wide", 0, nil, 12),
    "rttvr-germany__3rwjxnVvIkQ": ("full_frame", "table_too_wide", 0, nil, 10),
    "self__VID_20241019_161348_HDR10PLUS": ("center_4x3", "table_inside_crop", 12, nil, 6),
    "self__VID_20241020_154802": ("center_4x3", "table_inside_crop", 12, nil, 7),
  ]

  func load(_ name: String) throws -> Replay {
    let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures/tablenet-d2")!
    return try JSONDecoder().decode(Replay.self, from: Data(contentsOf: url))
  }

  func frame(
    _ left: Double, _ right: Double, width: Double = 1280, height: Double = 720, top: Double = 0.45,
    bottom: Double = 0.65, presence: Double = 1, truncation: Double = 0, corners: [Point]? = nil
  ) -> TableNetD2.Prediction {
    let x0 = left * width
    let x1 = right * width
    let y0 = top * height
    let y1 = bottom * height
    let inset = 0.15 * (x1 - x0)
    return TableNetD2.Prediction(
      presence: presence, truncation: truncation, visibility: [1, 1, 1, 1], cornerScores: [1, 1, 1, 1],
      corners: corners ?? [Point(x0 + inset, y0), Point(x1 - inset, y0), Point(x1, y1), Point(x0, y1)],
      quadValid: true)
  }

  func unreliable() -> TableNetD2.Prediction { frame(0.3, 0.6, presence: 0.1) }

  func testReplayFixturesMatchFrozenReference() throws {
    for (name, expected) in Self.replay {
      let data = try load(name)
      let selected = TableNetD2.selectView(data.frames, width: data.w, height: data.h)
      XCTAssertEqual(selected.view, expected.view, name)
      XCTAssertEqual(selected.reason, expected.reason, name)
      XCTAssertEqual(selected.cropVotes, expected.votes, name)
      XCTAssertEqual(selected.reliableCount, 12, name)
      switch TableNetD2.aggregateCalibration(data.frames, width: data.w, height: data.h) {
      case .success(let outcome):
        XCTAssertNil(expected.calibration, name)
        XCTAssertEqual(outcome.corners.count, 4, name)
        XCTAssertEqual(outcome.details.consistentCount, expected.consistent, name)
      case .failure(let rejection):
        XCTAssertEqual(rejection.details.rejectionReason, expected.calibration, name)
        XCTAssertEqual(rejection.details.consistentCount, expected.consistent, name)
        XCTAssertEqual(rejection.error.code, "AUTO_CALIBRATION_FAILED")
      }
    }
  }

  func testThresholdBoundaryReplays() throws {
    let widths: [String: Double] = [
      "self__VID_20241020_154802": 0.520777, "self__VID_20241019_161348_HDR10PLUS": 0.512770,
      "rttvr-germany__3rwjxnVvIkQ": 0.529191,
    ]
    for (name, width) in widths {
      let data = try load(name)
      XCTAssertEqual(TableNetD2.selectView(data.frames, width: data.w, height: data.h).segments[0].width, width, accuracy: 1e-6)
    }
  }

  func testReliableFrameAndCropVoteBoundaries() {
    let five = Array(repeating: frame(0.30, 0.70), count: 5) + Array(repeating: unreliable(), count: 7)
    let six = Array(repeating: frame(0.30, 0.70), count: 6) + Array(repeating: unreliable(), count: 6)
    XCTAssertEqual(TableNetD2.selectView(five, width: 1280, height: 720).reason, "too_few_reliable_frames")
    let selected = TableNetD2.selectView(six, width: 1280, height: 720)
    XCTAssertEqual(selected.reliableCount, 6)
    XCTAssertEqual([selected.view, selected.reason], ["full_frame", "insufficient_crop_votes"])
    let sevenVotes = Array(repeating: frame(0.30, 0.70), count: 7) + Array(repeating: frame(0.05, 0.95), count: 5)
    let sixVotes = Array(repeating: frame(0.30, 0.70), count: 6) + Array(repeating: frame(0.05, 0.95), count: 6)
    XCTAssertEqual(TableNetD2.selectView(sevenVotes, width: 1280, height: 720).view, "center_4x3")
    let decision = TableNetD2.selectView(sixVotes, width: 1280, height: 720)
    XCTAssertEqual([decision.view, decision.reason], ["full_frame", "table_too_wide"])
    XCTAssertEqual(decision.cropVotes, 6)
  }

  func testWidthAndMarginBoundaries() {
    func view(_ left: Double, _ right: Double) -> TableNetD2.ViewSelection {
      TableNetD2.selectView(Array(repeating: frame(left, right), count: 12), width: 1280, height: 720)
    }
    XCTAssertEqual(view(0.236, 0.236 + 0.528).view, "center_4x3")
    XCTAssertEqual(view(0.236, 0.236 + 0.528 + 1e-6).reason, "table_too_wide")
    XCTAssertEqual(view(0.155, 0.355).view, "center_4x3")
    XCTAssertEqual(view(0.645, 0.845).view, "center_4x3")
    XCTAssertEqual(view(0.1549, 0.3549).reason, "table_near_crop_edge")
    XCTAssertEqual(view(0.6451, 0.8451).reason, "table_near_crop_edge")
    let truncated = TableNetD2.selectView(Array(repeating: frame(0.3, 0.7, truncation: 0.5), count: 12), width: 1280, height: 720)
    XCTAssertEqual(truncated.reason, "too_few_reliable_frames")
    XCTAssertEqual(truncated.samples[0].failureReason, "table_truncated")
  }

  func testOffCenterRequiresBothStrictRatiosAndSevenEligibleVotes() {
    func select(_ frames: [TableNetD2.Prediction]) -> TableNetD2.ViewSelection {
      TableNetD2.selectView(frames, width: 1280, height: 720)
    }
    let left = frame(0.1847, 0.6555)
    let right = frame(0.3445, 0.8153)
    let middle = frame(0.3, 0.7)
    for side in [left, right] {
      let decision = select(Array(repeating: side, count: 7) + Array(repeating: middle, count: 5))
      XCTAssertEqual(decision.view, "full_frame")
      XCTAssertEqual(decision.reason, "table_off_center")
      XCTAssertEqual(decision.cropVotes, 12)
      XCTAssertEqual(select(Array(repeating: side, count: 6) + Array(repeating: middle, count: 6)).view, "center_4x3")
    }
    let tail = Array(repeating: middle, count: 5)
    XCTAssertEqual(select(Array(repeating: left, count: 3) + Array(repeating: right, count: 4) + tail).reason, "table_off_center")
    XCTAssertEqual(select(Array(repeating: left, count: 5) + Array(repeating: frame(0.08, 0.45), count: 2) + tail).view, "center_4x3")
    for (x, width) in [(0.181, 0.4), (0.1875, 0.5)] {
      XCTAssertEqual(select(Array(repeating: frame(x, x + width), count: 12)).view, "center_4x3")
      XCTAssertEqual(select(Array(repeating: frame(x - 1e-5, x + width - 1e-5), count: 12)).reason, "table_off_center")
    }
    let rounded = frame(0.34, 0.822, width: 520, height: 292)
    XCTAssertEqual(TableNetD2.selectView(Array(repeating: rounded, count: 12), width: 520, height: 292).reason, "table_off_center")
    let portrait = frame(0.04, 0.50, width: 1080, height: 1920, top: 0.40, bottom: 0.60)
    XCTAssertEqual(TableNetD2.selectView(Array(repeating: portrait, count: 12), width: 1080, height: 1920).view, "center_4x3")
  }

  func testSegmentsAndInconsistentCameras() {
    let a = frame(0.30, 0.60)
    let b = frame(0.50, 0.80)
    let single = TableNetD2.selectView(Array(repeating: a, count: 5) + [b] + Array(repeating: a, count: 6), width: 1280, height: 720)
    XCTAssertEqual(single.segments.map(\.frameCount), [11])
    XCTAssertEqual(single.cameraChanges, 0)
    let two = TableNetD2.selectView(Array(repeating: a, count: 6) + Array(repeating: b, count: 6), width: 1280, height: 720)
    XCTAssertEqual(two.segments.map(\.frameCount), [6, 6])
    XCTAssertEqual(two.cameraChanges, 1)
    XCTAssertEqual(two.view, "center_4x3")
    let alternating = (0..<4).flatMap { _ in [frame(0.20, 0.50), frame(0.40, 0.70), frame(0.55, 0.84)] }
    XCTAssertEqual(TableNetD2.selectView(alternating, width: 1280, height: 720).reason, "table_position_inconsistent")
  }

  func testNonSixteenByNineWindows() {
    let window = TableNetD2.cropWindow(width: 1068, height: 600)
    XCTAssertEqual(window.x0, 134.0 / 1068)
    XCTAssertEqual(window.x1, 934.0 / 1068)
    XCTAssertEqual(TableNetD2.widthThreshold(cropWidth: window.x1 - window.x0), 0.528 * (800.0 / 1068) / 0.75, accuracy: 1e-12)
    XCTAssertTrue(TableNetD2.cropEqualsFrame(width: 1440, height: 1080))
    XCTAssertTrue(TableNetD2.cropEqualsFrame(width: 1450, height: 1080))
    XCTAssertFalse(TableNetD2.cropEqualsFrame(width: 1280, height: 720))
    let inside = Array(repeating: frame(0.2, 0.8, width: 1080, height: 1920, top: 0.40, bottom: 0.60), count: 12)
    let outside = Array(repeating: frame(0.2, 0.8, width: 1080, height: 1920, top: 0.25, bottom: 0.60), count: 12)
    XCTAssertEqual(TableNetD2.selectView(inside, width: 1080, height: 1920).view, "center_4x3")
    XCTAssertEqual(TableNetD2.selectView(outside, width: 1080, height: 1920).reason, "table_near_crop_edge")
    let wide = TableNetD2.cropWindow(width: 2560, height: 1080)
    XCTAssertEqual(TableNetD2.widthThreshold(cropWidth: wide.x1 - wide.x0), 0.396, accuracy: 1e-12)
    XCTAssertEqual(TableNetD2.selectView(Array(repeating: frame(0.30, 0.70, width: 2560, height: 1080), count: 12), width: 2560, height: 1080).reason, "table_too_wide")
    XCTAssertEqual(TableNetD2.selectView(Array(repeating: frame(0.32, 0.68, width: 2560, height: 1080), count: 12), width: 2560, height: 1080).view, "center_4x3")
  }

  func testCalibrationBoundariesAndGeometryFailures() {
    let a = frame(0.30, 0.60)
    let far = frame(0.10, 0.90, top: 0.2, bottom: 0.8)
    guard case .success(let outcome) = TableNetD2.aggregateCalibration(
      Array(repeating: a, count: 6) + Array(repeating: far, count: 5) + [unreliable()], width: 1280, height: 720)
    else { return XCTFail("six consistent frames calibrate") }
    XCTAssertEqual(outcome.details.consistentCount, 6)
    XCTAssertEqual(outcome.corners, TableNetD2.screenOrder(a.corners))
    func reason(_ frames: [TableNetD2.Prediction]) -> String? {
      if case .failure(let rejection) = TableNetD2.aggregateCalibration(frames, width: 1280, height: 720) {
        return rejection.details.rejectionReason
      }
      return nil
    }
    XCTAssertEqual(reason(Array(repeating: a, count: 5) + Array(repeating: far, count: 3) + Array(repeating: unreliable(), count: 4)), "too_few_consistent_frames")
    XCTAssertTrue(["too_few_consistent_frames", "conflicting_camera_positions"].contains(
      reason(Array(repeating: a, count: 6) + Array(repeating: frame(0.4, 0.8), count: 6))))
    let wideFar = frame(0.3, 0.6, corners: [Point(300, 300), Point(900, 300), Point(700, 400), Point(500, 400)])
    XCTAssertEqual(reason(Array(repeating: wideFar, count: 12)), "edge_ratio")
    let outside = frame(0.3, 0.6, corners: [Point(-5, 300), Point(900, 300), Point(1000, 400), Point(100, 400)])
    XCTAssertEqual(reason(Array(repeating: outside, count: 12)), "geometry_check_failed")
  }

  func testScreenOrderStartsTopLeftClockwise() {
    let shuffled = [Point(900, 400), Point(300, 200), Point(250, 400), Point(800, 200)]
    XCTAssertEqual(TableNetD2.screenOrder(shuffled), [Point(300, 200), Point(800, 200), Point(900, 400), Point(250, 400)])
    let steep = [Point(300, 300), Point(800, 300), Point(900, 400), Point(100, 400)]
    XCTAssertEqual(TableNetD2.screenOrder(steep), [Point(300, 300), Point(800, 300), Point(900, 400), Point(100, 400)])
    let oblique = frame(0.3, 0.7, corners: [Point(834.7, 418.3), Point(465.5, 379.4), Point(690.8, 304.9), Point(935.5, 316.2)])
    guard case .success(let outcome) = TableNetD2.aggregateCalibration(Array(repeating: oblique, count: 12), width: 1280, height: 720) else {
      return XCTFail("oblique side-angled table should pass calibration")
    }
    XCTAssertEqual(outcome.corners, [Point(690.8, 304.9), Point(935.5, 316.2), Point(834.7, 418.3), Point(465.5, 379.4)])
  }

  func testHeatmapDecodingSubpixelAndHomographyRefinement() throws {
    let w = TableNetD2.heatmapWidth
    let h = TableNetD2.heatmapHeight
    var maps = [Float](repeating: 0, count: 9 * w * h)
    let fit = try XCTUnwrap(TableNetD2.homography(
      from: Array(TableNetD2.tablePoints.prefix(4)),
      to: [Point(180, 100), Point(330, 100), Point(400, 200), Point(110, 200)]))
    let projected = try XCTUnwrap(TableNetD2.project(fit, TableNetD2.tablePoints))
    for (channel, point) in projected.enumerated() {
      let ix = Int((point.x / 4).rounded(.toNearestOrEven))
      let iy = Int((point.y / 4).rounded(.toNearestOrEven))
      maps[channel * w * h + iy * w + ix] = 1
      maps[channel * w * h + iy * w + ix + 1] = 0.5
      maps[channel * w * h + iy * w + ix - 1] = 0.25
    }
    var (points, scores) = TableNetD2.decodeHeatmaps(maps, width: w, height: h)
    XCTAssertEqual(scores.min()!, 1, accuracy: 1e-9)
    let dx = 0.5 * (0.25 - 0.5) / (0.25 - 2 + 0.5)
    XCTAssertEqual(points[0].x, ((projected[0].x / 4).rounded(.toNearestOrEven) + dx) * 4, accuracy: 1e-9)
    points[8] = Point(points[8].x + 40, points[8].y + 40)
    let corners = TableNetD2.solveCorners(points, scores)
    XCTAssertLessThan(zip(corners, points.prefix(4)).map { max(abs($0.x - $1.x), abs($0.y - $1.y)) }.max()!, 4)
    var low = scores
    for index in 3..<9 { low[index] = 0.1 }
    XCTAssertEqual(TableNetD2.solveCorners(points, low), Array(points.prefix(4)))
  }

  func testSamplingPositionsAndThumbnail() {
    let times = TableNetD2.sampleTimes(duration: 120)
    XCTAssertEqual(times.count, 12)
    XCTAssertEqual(times[0], 5, accuracy: 1e-12)
    XCTAssertEqual(times[11], 115, accuracy: 1e-12)
    XCTAssertEqual(TableNetD2.sampleTimes(duration: 1).last!, 0.75, accuracy: 1e-12)
    XCTAssert(TableNetD2.thumbnailSize(width: 1920, height: 1080) == (768, 432))
    XCTAssert(TableNetD2.thumbnailSize(width: 1080, height: 1920) == (432, 768))
    XCTAssert(TableNetD2.thumbnailSize(width: 640, height: 360) == (640, 360))
    XCTAssert(TableNetD2.thumbnailSize(width: 1068, height: 600) == (768, 431))
  }

  struct Parity: Decodable {
    struct Frame: Decodable {
      var width: Int
      var height: Int
      var letterbox: [String: Double]
      var heatmaps: String
      var visibility: [Float]
      var presence: Float
      var truncation: Float
      var expected: TableNetD2.Prediction
    }
    var frames: [Frame]
  }

  /// Same raw D2 outputs as Python: points and corners within 1e-3 px.
  func testRawOutputsDecodeLikePython() throws {
    let url = Bundle.module.url(forResource: "tablenet-d2-parity", withExtension: "json", subdirectory: "Fixtures")!
    let fixture = try JSONDecoder().decode(Parity.self, from: Data(contentsOf: url))
    XCTAssertFalse(fixture.frames.isEmpty)
    for frame in fixture.frames {
      let packed = try XCTUnwrap(Data(base64Encoded: frame.heatmaps))
      let raw = try (packed as NSData).decompressed(using: .zlib) as Data
      let halves = raw.withUnsafeBytes { Array($0.bindMemory(to: UInt16.self)) }
      let heatmaps = halves.map { Float(Float16(bitPattern: UInt16(littleEndian: $0))) }
      XCTAssertEqual(heatmaps.count, 9 * TableNetD2.heatmapWidth * TableNetD2.heatmapHeight)
      let box = TableNetD2.Letterbox(width: frame.width, height: frame.height)
      XCTAssertEqual(box.thumbWidth, Int(frame.letterbox["thumb_width"]!))
      XCTAssertEqual(box.scale, frame.letterbox["scale"]!, accuracy: 1e-12)
      XCTAssertEqual(box.offsetY, frame.letterbox["offset_y"]!, accuracy: 1e-12)
      let actual = TableNetD2.predictFrame(
        heatmaps: heatmaps, visibility: frame.visibility, presence: frame.presence, truncation: frame.truncation,
        box: box, width: frame.width, height: frame.height)
      let expected = frame.expected
      XCTAssertEqual(actual.failureReason, expected.failureReason)
      XCTAssertEqual(actual.quadValid, expected.quadValid)
      XCTAssertEqual(actual.presence, expected.presence, accuracy: 1e-6)
      XCTAssertEqual(actual.truncation, expected.truncation, accuracy: 1e-6)
      for (a, e) in zip(actual.pointScores!, expected.pointScores!) { XCTAssertEqual(a, e, accuracy: 1e-9) }
      for (a, e) in zip(actual.points!, expected.points!) { XCTAssertLessThanOrEqual(a.distance(to: e), 1e-3) }
      for (a, e) in zip(actual.corners, expected.corners) { XCTAssertLessThanOrEqual(a.distance(to: e), 1e-3) }
    }
  }
}
