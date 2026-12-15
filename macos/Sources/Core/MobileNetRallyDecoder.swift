import CryptoKit
import Foundation

/// Fast-mode phase in a TTcut analysis result (snake_case, as the shared schema).
public struct SmallPhase: Codable, Equatable, Sendable {
  public var label: String
  public var startFrame: Int
  public var endFrame: Int
  public var startSec: Double
  public var endSec: Double
  public var durationSec: Double
  public var meanScore: Double?
  enum CodingKeys: String, CodingKey {
    case label, startFrame = "start_frame", endFrame = "end_frame", startSec = "start_sec"
    case endSec = "end_sec", durationSec = "duration_sec", meanScore = "mean_score"
  }
}

/// A rally kept by TTcut: clipped to the media and with at least two seconds of play.
public struct SmallRally: Codable, Equatable, Sendable {
  public var id: String
  public var index: Int
  public var startTimeSeconds: Double
  public var endTimeSeconds: Double
  public var kind: String
  public var hasServe: Bool
  public var hasPlay: Bool
  public var touchesVideoStart: Bool
  public var touchesVideoEnd: Bool
  public var phases: [SmallPhase]
  enum CodingKeys: String, CodingKey {
    case id, index, kind, phases, startTimeSeconds = "start_time_seconds", endTimeSeconds = "end_time_seconds"
    case hasServe = "has_serve", hasPlay = "has_play"
    case touchesVideoStart = "touches_video_start", touchesVideoEnd = "touches_video_end"
  }
}

/// Reference pipeline rally before TTcut's filter (`rallies` of `recognize`).
public struct RecognizedRally: Equatable, Sendable {
  public var startSec: Double
  public var endSec: Double
  public var phases: [SmallPhase]
  public var hasServe: Bool
  public var hasPlay: Bool
  public var kind: String
  public var touchesVideoStart: Bool
  public var touchesVideoEnd: Bool
}

public struct RecognizedTimeline: Equatable, Sendable {
  public var segments: [SmallPhase]
  public var rallies: [RecognizedRally]
}

/// Swift port of worker/ttcut_worker/mobilenet_decoder.py (frozen v5 policy).
/// Arithmetic order and round-half-to-even match the Python reference; the
/// parity fixture comes from the source repository's own `recognize`.
public struct MobileNetRallyDecoder: Sendable {
  public static let policyFilename = "rally_decoder_v5_merged75v_ema_6fps.json"
  public static let policySHA256 = "1296809b240496f31e4df6e7c1a12ae3dfc44a6330f48c5ab9471f828a92cf5f"
  public static let checkpointSHA256 = "3ae84a103f1ba6a7e1662c465a17ab2899f4764d5b4380a189da82774f4f459a"
  public static let modelID = "54429b3382cb9e85-6fps-merged75v-ema-refit-v5"
  public static let algorithm = "huji_evidence_refinement_v1"
  public static let analysisFPS = 6.0
  public static let minPlaySeconds = 2.0
  static let classes = ["serve", "play", "other"]
  static let windows = [0.2, 0.5, 1.0, 2.0, 4.0]

  struct Policy: Decodable {
    struct Calibration: Decodable {
      var type: String
      var windows_sec: [Double]
      var mean: [Double]
      var scale: [Double]
      var coefficients: [[Double]]
      var bias: [Double]
    }
    struct Decoder: Decodable {
      var min_duration_sec: [Double]
      var switch_cost: Double
      var transition_cost: [[Double]]
    }
    struct Refinement: Decodable {
      var raw_activity_weight: Double
      var evidence_threshold: Double
      var evidence_window_sec: Double
      var evidence_fraction: Double
      var max_growth_sec: Double
      var max_bridge_sec: Double
    }
    var schema_version: Int
    var analysis_fps: Double
    var class_order: [String]
    var checkpoint_sha256: String
    var algorithm: String
    var model_id: String
    var raw_activity_weight: Double?
    var calibration: Calibration
    var decoder: Decoder
    var refinement: Refinement
  }

  let policy: Policy

  public init(policyURL: URL) throws {
    guard let data = try? Data(contentsOf: policyURL) else {
      throw TTError("MODEL_MISSING", policyURL.path)
    }
    try self.init(policyData: data)
  }

  public init(policyData data: Data) throws {
    let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    guard digest == Self.policySHA256 else {
      throw TTError("MODEL_RESOURCE_ERROR", "Bundled rally policy SHA-256 mismatch.")
    }
    guard let policy = try? JSONDecoder().decode(Policy.self, from: data),
      policy.schema_version == 1, policy.class_order == Self.classes,
      policy.analysis_fps == Self.analysisFPS, policy.checkpoint_sha256 == Self.checkpointSHA256,
      policy.algorithm == Self.algorithm, policy.model_id == Self.modelID,
      policy.calibration.type == "multiscale_logistic_v1", policy.calibration.windows_sec == Self.windows,
      policy.calibration.mean.count == 51, policy.calibration.scale.count == 51,
      policy.calibration.coefficients.count == 51, policy.calibration.coefficients.allSatisfy({ $0.count == 3 }),
      policy.calibration.bias.count == 3, policy.decoder.min_duration_sec.count == 3,
      policy.decoder.transition_cost.count == 3, policy.decoder.transition_cost.allSatisfy({ $0.count == 3 })
    else { throw TTError("MODEL_RESOURCE_ERROR", "Bundled rally policy has an unsupported format.") }
    self.policy = policy
  }

  // MARK: - Reference arithmetic helpers

  /// Python's built-in round(): half to even.
  public static func pyRound(_ value: Double) -> Int { Int(value.rounded(.toNearestOrEven)) }

  /// NumPy's pairwise summation for float64 reductions (np.mean, np.sum).
  static func pairwiseSum(_ values: ArraySlice<Double>) -> Double {
    let n = values.count
    let base = values.startIndex
    if n < 8 {
      var sum = -0.0
      for value in values { sum += value }
      return sum
    }
    if n <= 128 {
      var r = (0..<8).map { values[base + $0] }
      var i = 8
      while i < n - n % 8 {
        for k in 0..<8 { r[k] += values[base + i + k] }
        i += 8
      }
      var sum = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]))
      while i < n {
        sum += values[base + i]
        i += 1
      }
      return sum
    }
    var half = n / 2
    half -= half % 8
    return pairwiseSum(values[base..<(base + half)]) + pairwiseSum(values[(base + half)..<(base + n)])
  }

  /// Centered/trailing/leading window mean via prefix sums, like `mean_window`.
  static func meanWindow(_ values: [[Double]], left: Int, right: Int) -> [[Double]] {
    let n = values.count
    let width = values.first?.count ?? 0
    var prefix = [[Double]](repeating: [Double](repeating: 0, count: width), count: n + 1)
    for i in 0..<n {
      for c in 0..<width { prefix[i + 1][c] = prefix[i][c] + values[i][c] }
    }
    return (0..<n).map { i in
      let start = max(0, i - left)
      let end = min(n, i + right + 1)
      let count = Double(end - start)
      return (0..<width).map { (prefix[end][$0] - prefix[start][$0]) / count }
    }
  }

  static func meanWindow(_ values: [Double], left: Int, right: Int) -> [Double] {
    meanWindow(values.map { [$0] }, left: left, right: right).map { $0[0] }
  }

  static func validate(_ p: [[Double]]) throws {
    guard !p.isEmpty, p.allSatisfy({ row in
      row.count == 3 && row.allSatisfy { $0.isFinite && $0 >= 0 && $0 <= 1 }
        && abs(row[0] + row[1] + row[2] - 1) <= 1e-4 + 1e-5
    }) else {
      throw TTError("INFERENCE_ERROR", "Expected a nonempty N x 3 sequence of finite softmax scores")
    }
  }

  // MARK: - Pipeline

  func features(_ values: [[Double]], fps: Double) -> [[Double]] {
    var blocks: [[[Double]]] = [values, values.map { $0.map { log(max($0, 1e-5)) } }]
    for seconds in Self.windows {
      let half = max(1, Self.pyRound(seconds * fps / 2))
      let radius = max(1, Self.pyRound(seconds * fps))
      blocks.append(Self.meanWindow(values, left: half, right: half))
      blocks.append(Self.meanWindow(values, left: radius, right: 0))
      blocks.append(Self.meanWindow(values, left: 0, right: radius))
    }
    // np.column_stack(...).astype(np.float32)
    return (0..<values.count).map { i in blocks.flatMap { $0[i] }.map { Double(Float($0)) } }
  }

  func calibrate(_ values: [[Double]], fps: Double) -> [[Double]] {
    let model = policy.calibration
    return features(values, fps: fps).map { row in
      let x = (0..<51).map { (row[$0] - model.mean[$0]) / model.scale[$0] }
      var logits = (0..<3).map { c -> Double in
        var sum = 0.0
        for k in 0..<51 { sum += x[k] * model.coefficients[k][c] }
        return sum + model.bias[c]
      }
      let top = logits.max()!
      logits = logits.map { exp($0 - top) }
      let total = logits[0] + logits[1] + logits[2]
      return logits.map { $0 / total }
    }
  }

  func combineActivity(raw: [[Double]], calibrated: [[Double]], fps: Double, weight: Double) -> [[Double]] {
    let radius = max(1, Self.pyRound(0.15 * fps))
    let rawActive = Self.meanWindow(raw.map { $0[0] + $0[1] }, left: radius, right: radius)
    return calibrated.indices.map { i in
      let calibratedActive = calibrated[i][0] + calibrated[i][1]
      let active = weight * rawActive[i] + (1 - weight) * calibratedActive
      let denominator = max(calibratedActive, 1e-7)
      return [active * (calibrated[i][0] / denominator), active * (calibrated[i][1] / denominator), 1 - active]
    }
  }

  func decode(_ p: [[Double]], fps: Double) throws -> [Int] {
    try Self.validate(p)
    let config = policy.decoder
    let dwell = config.min_duration_sec.map { max(1, Int((($0 * fps) - 1e-9).rounded(.up))) }
    let n = p.count
    var prefix = [[Double]](repeating: [0, 0, 0], count: n + 1)
    for i in 0..<n {
      for c in 0..<3 { prefix[i + 1][c] = prefix[i][c] + log(max(p[i][c], 1e-7)) / fps }
    }
    var best = [[Double]](repeating: [-.infinity, -.infinity, -.infinity], count: n + 1)
    var previousClass = [[Int]](repeating: [-1, -1, -1], count: n + 1)
    var previousTime = [[Int]](repeating: [0, 0, 0], count: n + 1)
    var entryValue = [0.0, 0.0, 0.0]
    var entryTime = [0, 0, 0]
    var entryClass = [-1, -1, -1]
    var cost = config.transition_cost.map { $0.map { $0 + config.switch_cost } }
    for c in 0..<3 { cost[c][c] = .infinity }
    func argmax(_ values: [Double]) -> Int {
      var index = 0
      for i in 1..<values.count where values[i] > values[index] { index = i }
      return index
    }
    for end in 1...n {
      for state in 0..<3 {
        let start = end - dwell[state]
        let safe = max(start, 0)
        let candidates = (0..<3).map { best[safe][$0] - cost[$0][state] }
        let parent = argmax(candidates)
        let value = candidates[parent] - prefix[safe][state]
        if start >= 1 && value > entryValue[state] {
          entryValue[state] = value
          entryTime[state] = start
          entryClass[state] = parent
        }
      }
      for state in 0..<3 {
        best[end][state] = prefix[end][state] + entryValue[state]
        previousTime[end][state] = entryTime[state]
        previousClass[end][state] = entryClass[state]
      }
    }
    for state in 0..<3 {
      var start = max(1, n - dwell[state] + 1)
      while start < n {
        let parent = argmax((0..<3).map { best[start][$0] - cost[$0][state] })
        let value = best[start][parent] - cost[parent][state] + prefix[n][state] - prefix[start][state]
        if value > best[n][state] {
          best[n][state] = value
          previousTime[n][state] = start
          previousClass[n][state] = parent
        }
        start += 1
      }
    }
    var labels = [Int](repeating: 0, count: n)
    var end = n
    var state = argmax(best[n])
    while end > 0 {
      let start = previousTime[end][state]
      guard start < end, state >= 0 else { throw TTError("INFERENCE_ERROR", "Rally decoder backtrace failed") }
      for i in start..<end { labels[i] = state }
      state = previousClass[end][state]
      end = start
    }
    return labels
  }

  func decodeTimeline(_ probabilities: [[Double]], fps: Double) throws -> [Int] {
    let stride = max(1, Self.pyRound(fps / policy.analysis_fps))
    let pooled = Swift.stride(from: 0, to: probabilities.count, by: stride).map { start -> [Double] in
      let rows = probabilities[start..<min(probabilities.count, start + stride)]
      var sum = rows.first!
      for row in rows.dropFirst() { for c in 0..<3 { sum[c] += row[c] } }
      return sum.map { $0 / Double(rows.count) }
    }
    let decoded = try decode(pooled, fps: fps / Double(stride))
    return Array(decoded.flatMap { Array(repeating: $0, count: stride) }.prefix(probabilities.count))
  }

  static func segments(_ labels: [Int], fps: Double, scores: [[Double]]) -> [SmallPhase] {
    var result: [SmallPhase] = []
    var start = 0
    while start < labels.count {
      var end = start + 1
      while end < labels.count && labels[end] == labels[start] { end += 1 }
      let state = labels[start]
      result.append(SmallPhase(
        label: classes[state], startFrame: start + 1, endFrame: end,
        startSec: Double(start) / fps, endSec: Double(end) / fps, durationSec: Double(end - start) / fps,
        meanScore: pairwiseSum(scores[start..<end].map { $0[state] }[...]) / Double(end - start)))
      start = end
    }
    return result
  }

  static func coreIntervals(_ labels: [Int]) -> [(Int, Int)] {
    var result: [(Int, Int)] = []
    var start = 0
    while start < labels.count {
      var end = start + 1
      while end < labels.count && labels[end] == labels[start] { end += 1 }
      if labels[start] != 2 {
        if let last = result.last, last.1 == start, labels[start] == 1 {
          result[result.count - 1] = (last.0, end)
        } else {
          result.append((start, end))
        }
      }
      start = end
    }
    return result
  }

  func refine(_ labels: [Int], raw: [[Double]], calibrated: [[Double]], fps: Double) throws -> ([Int], [(Int, Int)]) {
    let config = policy.refinement
    try Self.validate(raw)
    try Self.validate(calibrated)
    var output = labels
    let cores = Self.coreIntervals(labels)
    guard !cores.isEmpty else { return (output, []) }
    let weight = config.raw_activity_weight
    let threshold = config.evidence_threshold
    let active = raw.indices.map {
      weight * (raw[$0][0] + raw[$0][1]) + (1 - weight) * (calibrated[$0][0] + calibrated[$0][1])
    }
    let radius = max(0, Self.pyRound(config.evidence_window_sec * fps / 2))
    let density = Self.meanWindow(active.map { $0 >= threshold ? 1.0 : 0.0 }, left: radius, right: radius)
    let localRadius = max(0, Self.pyRound(0.1 * fps))
    let localActive = Self.meanWindow(active, left: localRadius, right: localRadius)
    let supported = active.indices.map { density[$0] >= config.evidence_fraction && localActive[$0] >= threshold }
    var merged = [cores[0]]
    for (start, end) in cores.dropFirst() {
      let (previousStart, previousEnd) = merged[merged.count - 1]
      let gap = start - previousEnd
      let compatible = labels[previousEnd - 1] == 0 && labels[start] == 1
      if gap > 0 && Double(gap) <= config.max_bridge_sec * fps + 1e-9 && compatible
        && supported[previousEnd..<start].allSatisfy({ $0 })
      {
        let midpoint = (previousEnd + start) / 2
        for i in previousEnd..<midpoint { output[i] = labels[previousEnd - 1] }
        for i in midpoint..<start { output[i] = labels[start] }
        merged[merged.count - 1] = (previousStart, end)
      } else {
        merged.append((start, end))
      }
    }
    let growth = Self.pyRound(config.max_growth_sec * fps)
    var result: [(Int, Int)] = []
    for (index, (start, end)) in merged.enumerated() {
      var leftLimit = max(0, start - growth)
      var rightLimit = min(labels.count, end + growth)
      if index > 0 { leftLimit = max(leftLimit, (merged[index - 1].1 + start + 1) / 2) }
      if index + 1 < merged.count { rightLimit = min(rightLimit, (end + merged[index + 1].0 + 1) / 2) }
      var begin = start
      var finish = end
      while begin > leftLimit && supported[begin - 1] { begin -= 1 }
      while finish < rightLimit && supported[finish] { finish += 1 }
      for i in begin..<start { output[i] = labels[start] }
      for i in end..<finish { output[i] = labels[end - 1] }
      result.append((begin, finish))
    }
    return (output, result)
  }

  static func assemble(_ intervals: [(Int, Int)], phases: [SmallPhase], fps: Double, length: Int) -> [RecognizedRally] {
    intervals.map { start, end in
      var local: [SmallPhase] = []
      for phase in phases {
        let left = max(start, phase.startFrame - 1)
        let right = min(end, phase.endFrame)
        if left >= right || phase.label == "other" { continue }
        var item = phase
        if left != phase.startFrame - 1 || right != phase.endFrame { item.meanScore = nil }
        item.startFrame = left + 1
        item.endFrame = right
        item.startSec = Double(left) / fps
        item.endSec = Double(right) / fps
        item.durationSec = Double(right - left) / fps
        local.append(item)
      }
      let hasServe = local.contains { $0.label == "serve" }
      let hasPlay = local.contains { $0.label == "play" }
      return RecognizedRally(
        startSec: Double(start) / fps, endSec: Double(end) / fps, phases: local,
        hasServe: hasServe, hasPlay: hasPlay,
        kind: hasServe && hasPlay ? "serve_and_play" : hasServe ? "serve_only" : "play_only",
        touchesVideoStart: start == 0, touchesVideoEnd: end == length)
    }
  }

  /// `rally_detection.pipeline.recognize` for N x 3 softmax scores sampled at `fps`.
  public func recognize(_ scores: [[Double]], fps: Double) throws -> RecognizedTimeline {
    try Self.validate(scores)
    let calibrated = calibrate(scores, fps: fps)
    let probabilities = combineActivity(
      raw: scores, calibrated: calibrated, fps: fps, weight: policy.raw_activity_weight ?? 0)
    var labels = try decodeTimeline(probabilities, fps: fps)
    let intervals: [(Int, Int)]
    (labels, intervals) = try refine(labels, raw: scores, calibrated: calibrated, fps: fps)
    let phases = Self.segments(labels, fps: fps, scores: probabilities)
    return RecognizedTimeline(
      segments: phases, rallies: Self.assemble(intervals, phases: phases, fps: fps, length: labels.count))
  }

  /// Clip to the media duration and keep rallies with at least two seconds of play.
  public static func ttcutRallies(_ recognized: RecognizedTimeline, duration: Double) -> (segments: [SmallPhase], rallies: [SmallRally]) {
    func clipped(_ values: [SmallPhase]) -> [SmallPhase] {
      values.compactMap { phase in
        let end = min(phase.endSec, duration)
        guard end > phase.startSec else { return nil }
        if end == phase.endSec { return phase }
        var item = phase
        item.endSec = end
        item.durationSec = end - phase.startSec
        return item
      }
    }
    var rallies: [SmallRally] = []
    for source in recognized.rallies {
      let end = min(source.endSec, duration)
      guard end > source.startSec else { continue }
      let phases = clipped(source.phases)
      var play = 0.0
      for phase in phases where phase.label == "play" {
        play += max(0, min(phase.endSec, end) - max(phase.startSec, source.startSec))
      }
      guard play + 1e-9 >= minPlaySeconds else { continue }
      let index = rallies.count + 1
      rallies.append(SmallRally(
        id: String(format: "rally_%03d", index), index: index,
        startTimeSeconds: source.startSec, endTimeSeconds: end, kind: source.kind,
        hasServe: source.hasServe, hasPlay: source.hasPlay,
        touchesVideoStart: source.touchesVideoStart, touchesVideoEnd: source.touchesVideoEnd,
        phases: phases))
    }
    return (clipped(recognized.segments), rallies)
  }
}
