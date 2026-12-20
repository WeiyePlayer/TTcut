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

/// A MobileNetV4 rally kept by C3: raw recognition boundaries plus C3 default clip boundaries.
public struct FastRally: Codable, Equatable, Sendable {
  public var id: String
  public var index: Int
  public var sourceRallyID: Int
  public var startTimeSeconds: Double
  public var endTimeSeconds: Double
  public var kind: String
  public var hasServe: Bool
  public var hasPlay: Bool
  public var touchesVideoStart: Bool
  public var touchesVideoEnd: Bool
  public var phases: [SmallPhase]
  public var defaultClipStartTimeSeconds: Double
  public var defaultClipEndTimeSeconds: Double
  enum CodingKeys: String, CodingKey {
    case id, index, kind, phases
    case sourceRallyID = "source_rally_id"
    case startTimeSeconds = "start_time_seconds"
    case endTimeSeconds = "end_time_seconds"
    case hasServe = "has_serve"
    case hasPlay = "has_play"
    case touchesVideoStart = "touches_video_start"
    case touchesVideoEnd = "touches_video_end"
    case defaultClipStartTimeSeconds = "default_clip_start_time_seconds"
    case defaultClipEndTimeSeconds = "default_clip_end_time_seconds"
  }
}

/// Raw rally assembled from Balanced Viterbi labels before C3 filtering.
public struct RecognizedRally: Equatable, Sendable {
  public var rallyID: Int
  public var startSec: Double
  public var endSec: Double
  public var durationSec: Double
  public var phases: [SmallPhase]
  public var hasServe: Bool
  public var hasPlay: Bool
  public var kind: String
  public var touchesVideoStart: Bool
  public var touchesVideoEnd: Bool
}

public struct RecognizedTimeline: Equatable, Sendable {
  public var labels: [Int]
  public var segments: [SmallPhase]
  public var rallies: [RecognizedRally]
}

public struct C3Clip: Equatable, Sendable {
  public var rallyID: Int
  public var kind: String
  public var startSec: Double
  public var endSec: Double
  public var playDurationSec: Double
}

/// Fast-mode rally-model input chosen once per video by TableNet D2.
public enum FastView: String, Codable, CaseIterable, Sendable {
  case center4x3 = "center_4x3"
  case fullFrame = "full_frame"

  public var inputWidth: Int { self == .center4x3 ? 340 : 448 }
  public var inputHeight: Int { self == .center4x3 ? 255 : 252 }
  /// Compiled Core ML model name (without `.mlmodelc`).
  public var modelName: String { self == .center4x3 ? "MobileNetV4Dual4x3" : "MobileNetV4DualFull" }
  public func preprocessing(hdr: Bool) -> String {
    switch (self, hdr) {
    case (.center4x3, false): return "ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1"
    case (.center4x3, true): return "ffmpeg_setpts_fps6_near_hable_center4x3_bicubic_340x255_imagenet_v1"
    case (.fullFrame, false): return "ffmpeg_setpts_fps6_near_fullfit_bicubic_448x252_pad0_imagenet_v1"
    case (.fullFrame, true): return "ffmpeg_setpts_fps6_near_hable_fullfit_bicubic_448x252_pad0_imagenet_v1"
    }
  }
}

/// Swift port of worker/ttcut_worker/mobilenet_decoder.py (Balanced Viterbi + C5).
public struct MobileNetRallyDecoder: Sendable {
  public static let policyFilename = "rally_decoder_v5_balanced_viterbi_dual1250_6fps.json"
  public static let policySHA256 = "03d9d899b71720cc3d35735e1ad0a23aa75e8b2a1eb05122028920b12509321e"
  public static let checkpointSHA256 = "19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f"
  public static let modelID = "mobilenetv4_conv_medium_dual_s1250_ema"
  public static let decoderID = "E5a_sm_moving_average0.50_vit_sc0.15_m1.15_cb0.70"
  public static let algorithm = "balanced_viterbi_v1"
  public static let clipPolicyID = "c5_v1"
  public static let analysisFPS = 6.0
  public static let keepServeOnly = false
  public static let splitMergeMaxGapSeconds = 1.5
  public static let minPlayWithServeSeconds = 1.5
  public static let minPlayWithoutServeSeconds = 2.0
  /// C5: a serve-and-play clip starts at most 1.5 s before the first play.
  public static let maxServeLeadSeconds = 1.5
  /// The historical C3 lead, kept for parity fixtures of saved v5 results.
  public static let c3MaxServeLeadSeconds = 2.5
  public static let fallbackLeadSeconds = 0.6
  public static let postRollSeconds = 0.2
  public static let mergeToleranceSeconds = 1e-6

  static let classes = ["serve", "play", "other"]
  static let serveClass = 0
  static let playClass = 1
  static let otherClass = 2

  struct Policy: Decodable {
    struct DecoderConfig: Decodable {
      var serve_bias: Double
      var serve_multiplier: Double
      var temperature: Double
      var switch_cost: Double
      var transition_cost: [[Double]]
      var min_duration_sec: [Double]
      var serve_context_bias: Double
      var context_lookback_sec: Double
      var context_play_prob: Double
      var context_play_dur_sec: Double
      var context_play_gap_sec: Double
      var context_min_serve_prob: Double
      var smooth_method: String
      var smooth_window_sec: Double
      var causal_smooth: Bool
      var post_lookback: String?
    }
    struct ViewPreprocessing: Decodable {
      var sdr: String
      var hdr: String
      var input_width: Int
      var input_height: Int
    }
    struct ClipPolicy: Decodable {
      var id: String
      var keep_serve_only: Bool
      var split_merge_max_gap_seconds: Double
      var min_play_with_serve_seconds: Double
      var min_play_without_serve_seconds: Double
      var max_serve_lead_seconds: Double
      var fallback_lead_seconds: Double
      var post_roll_seconds: Double
      var merge_tolerance_seconds: Double
    }
    var schema_version: Int
    var analysis_fps: Double
    var class_order: [String]
    var checkpoint_sha256: String
    var model_id: String
    var decoder_id: String
    var algorithm: String
    var clip_policy_id: String
    var preprocessing: [String: ViewPreprocessing]
    var decoder: DecoderConfig
    var clip_policy: ClipPolicy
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
      policy.schema_version == 3,
      Set(policy.preprocessing.keys) == Set(FastView.allCases.map(\.rawValue)),
      FastView.allCases.allSatisfy({ view in
        let entry = policy.preprocessing[view.rawValue]!
        return entry.sdr == view.preprocessing(hdr: false) && entry.hdr == view.preprocessing(hdr: true)
          && entry.input_width == view.inputWidth && entry.input_height == view.inputHeight
      }),
      policy.class_order == Self.classes,
      policy.analysis_fps == Self.analysisFPS,
      policy.checkpoint_sha256 == Self.checkpointSHA256,
      policy.model_id == Self.modelID,
      policy.decoder_id == Self.decoderID,
      policy.algorithm == Self.algorithm,
      policy.clip_policy_id == Self.clipPolicyID,
      policy.decoder.smooth_method == "moving_average",
      policy.decoder.causal_smooth == false,
      policy.decoder.post_lookback == nil,
      policy.decoder.min_duration_sec.count == 3,
      policy.decoder.min_duration_sec.allSatisfy({ $0.isFinite && $0 >= 0 }),
      policy.decoder.transition_cost.count == 3,
      policy.decoder.transition_cost.allSatisfy({ row in row.count == 3 && row.allSatisfy({ $0.isFinite && $0 >= 0 }) }),
      policy.clip_policy.id == Self.clipPolicyID,
      policy.clip_policy.keep_serve_only == Self.keepServeOnly,
      policy.clip_policy.split_merge_max_gap_seconds == Self.splitMergeMaxGapSeconds,
      policy.clip_policy.min_play_with_serve_seconds == Self.minPlayWithServeSeconds,
      policy.clip_policy.min_play_without_serve_seconds == Self.minPlayWithoutServeSeconds,
      policy.clip_policy.max_serve_lead_seconds == Self.maxServeLeadSeconds,
      policy.clip_policy.fallback_lead_seconds == Self.fallbackLeadSeconds,
      policy.clip_policy.post_roll_seconds == Self.postRollSeconds,
      policy.clip_policy.merge_tolerance_seconds == Self.mergeToleranceSeconds
    else {
      throw TTError("MODEL_RESOURCE_ERROR", "Bundled rally policy has an unsupported format.")
    }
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

  /// Centered/trailing/leading window mean via prefix sums, matching `mean_window`.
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

  static func validateAndNormalize(_ scores: [[Double]]) throws -> [[Double]] {
    if scores.isEmpty { return [] }
    var out: [[Double]] = []
    out.reserveCapacity(scores.count)
    for row in scores {
      guard row.count == 3, row.allSatisfy({ $0.isFinite && $0 >= -1e-6 && $0 <= 1.0 + 1e-6 }) else {
        throw TTError("INFERENCE_ERROR", "Expected N x 3 finite probabilities in [0, 1]")
      }
      let c0 = max(0.0, row[0])
      let c1 = max(0.0, row[1])
      let c2 = max(0.0, row[2])
      let total = c0 + c1 + c2
      guard total > 0.0, abs(total - 1.0) <= 1e-4 + 1e-5 else {
        throw TTError("INFERENCE_ERROR", "Probability row does not sum to 1")
      }
      out.append([c0 / total, c1 / total, c2 / total])
    }
    return out
  }

  static func smoothProbabilities(_ probs: [[Double]], fps: Double, windowSec: Double, causal: Bool) -> [[Double]] {
    let n = probs.count
    if n <= 1 || windowSec <= 0.0 { return probs }
    let winFrames = max(1, pyRound(windowSec * fps))
    if winFrames <= 1 { return probs }
    let smoothed: [[Double]]
    if causal {
      smoothed = meanWindow(probs, left: winFrames - 1, right: 0)
    } else {
      let halfLeft = winFrames / 2
      let halfRight = winFrames - 1 - halfLeft
      smoothed = meanWindow(probs, left: halfLeft, right: halfRight)
    }
    return smoothed.map { row in
      let denom = max(row[0] + row[1] + row[2], 1e-12)
      return [row[0] / denom, row[1] / denom, row[2] / denom]
    }
  }

  static func applyServeBias(_ probs: [[Double]], multiplier: Double) -> [[Double]] {
    if probs.isEmpty || multiplier == 1.0 { return probs }
    return probs.map { row in
      let s = row[0] * multiplier
      let p = row[1]
      let o = row[2]
      let total = s + p + o
      return [s / total, p / total, o / total]
    }
  }

  static func findConfirmedPlayRuns(
    _ probs: [[Double]],
    fps: Double,
    playConfirmProb: Double,
    playConfirmDurationSec: Double,
    allowGapSec: Double
  ) -> [(Int, Int)] {
    let n = probs.count
    if n == 0 { return [] }
    var rawRuns: [(Int, Int)] = []
    var i = 0
    while i < n {
      if probs[i][playClass] >= playConfirmProb && probs[i][playClass] >= probs[i][otherClass] {
        let start = i
        i += 1
        while i < n && probs[i][playClass] >= playConfirmProb && probs[i][playClass] >= probs[i][otherClass] {
          i += 1
        }
        rawRuns.append((start, i))
      } else {
        i += 1
      }
    }
    guard !rawRuns.isEmpty else { return [] }
    let maxGapFrames = pyRound(allowGapSec * fps)
    var merged: [(Int, Int)] = [rawRuns[0]]
    for (start, end) in rawRuns.dropFirst() {
      let (prevS, prevE) = merged[merged.count - 1]
      let gap = start - prevE
      if gap <= maxGapFrames {
        var strongServe = false
        if gap > 0 {
          var maxServe = -Double.infinity
          var sumServe = 0.0
          var sumPlay = 0.0
          for idx in prevE..<start {
            let sv = probs[idx][serveClass]
            if sv > maxServe { maxServe = sv }
            sumServe += sv
            sumPlay += probs[idx][playClass]
          }
          let meanServe = sumServe / Double(gap)
          let meanPlay = sumPlay / Double(gap)
          strongServe = maxServe >= 0.55 && meanServe > meanPlay
        }
        if !strongServe {
          merged[merged.count - 1] = (prevS, end)
          continue
        }
      }
      merged.append((start, end))
    }
    let minFrames = max(1, Int((playConfirmDurationSec * fps - 1e-9).rounded(.up)))
    return merged.filter { ($0.1 - $0.0) >= minFrames }
  }

  static func computeServeContextMask(
    _ probs: [[Double]],
    fps: Double,
    lookbackSec: Double,
    playProb: Double,
    playDurSec: Double,
    allowGapSec: Double,
    minServeProb: Double
  ) -> [Bool] {
    let n = probs.count
    var mask = [Bool](repeating: false, count: n)
    if n == 0 || lookbackSec <= 0.0 { return mask }
    let runs = findConfirmedPlayRuns(
      probs,
      fps: fps,
      playConfirmProb: playProb,
      playConfirmDurationSec: playDurSec,
      allowGapSec: allowGapSec)
    let lb = pyRound(lookbackSec * fps)
    for (ridx, (ps, _)) in runs.enumerated() {
      let prevEnd = ridx > 0 ? runs[ridx - 1].1 : 0
      let lo = max(prevEnd, ps - lb)
      if lo < ps {
        for t in lo..<ps {
          mask[t] = probs[t][serveClass] >= minServeProb && probs[t][serveClass] >= probs[t][playClass]
        }
      }
    }
    return mask
  }

  // MARK: - Viterbi & Assembly

  public func decodeLabels(_ scores: [[Double]], fps: Double = analysisFPS) throws -> [Int] {
    guard fps.isFinite, fps > 0 else {
      throw TTError("INVALID_REQUEST", "fps must be finite and positive")
    }
    let raw = try Self.validateAndNormalize(scores)
    if raw.isEmpty { return [] }
    let cfg = policy.decoder
    let smoothed = Self.smoothProbabilities(
      raw, fps: fps, windowSec: cfg.smooth_window_sec, causal: cfg.causal_smooth)
    let eff = Self.applyServeBias(smoothed, multiplier: cfg.serve_multiplier)
    let n = smoothed.count

    let denom = cfg.temperature * fps
    var emission = [[Double]](repeating: [0.0, 0.0, 0.0], count: n)
    for t in 0..<n {
      for c in 0..<3 {
        let clamped = min(1.0, max(1e-7, eff[t][c]))
        emission[t][c] = log(clamped) / denom
      }
      if cfg.serve_bias != 0.0 {
        emission[t][Self.serveClass] += cfg.serve_bias / fps
      }
    }

    if cfg.serve_context_bias > 0.0 {
      let ctxMask = Self.computeServeContextMask(
        smoothed,
        fps: fps,
        lookbackSec: cfg.context_lookback_sec,
        playProb: cfg.context_play_prob,
        playDurSec: cfg.context_play_dur_sec,
        allowGapSec: cfg.context_play_gap_sec,
        minServeProb: cfg.context_min_serve_prob)
      let bonus = cfg.serve_context_bias / fps
      for t in 0..<n where ctxMask[t] {
        emission[t][Self.serveClass] += bonus
      }
    }

    let dwell = cfg.min_duration_sec.map { max(1, Int((($0 * fps) - 1e-9).rounded(.up))) }
    var cost = cfg.transition_cost.map { $0.map { $0 + cfg.switch_cost } }
    for c in 0..<3 { cost[c][c] = .infinity }

    var prefix = [[Double]](repeating: [0, 0, 0], count: n + 1)
    for i in 0..<n {
      for c in 0..<3 { prefix[i + 1][c] = prefix[i][c] + emission[i][c] }
    }
    var best = [[Double]](repeating: [-.infinity, -.infinity, -.infinity], count: n + 1)
    var previousClass = [[Int]](repeating: [-1, -1, -1], count: n + 1)
    var previousTime = [[Int]](repeating: [0, 0, 0], count: n + 1)
    var entryValue = [0.0, 0.0, 0.0]
    var entryTime = [0, 0, 0]
    var entryClass = [-1, -1, -1]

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
      guard start < end, state >= 0 else {
        throw TTError("INFERENCE_ERROR", "Rally decoder backtrace failed")
      }
      for i in start..<end { labels[i] = state }
      state = previousClass[end][state]
      end = start
    }
    return labels
  }

  public static func segments(_ labels: [Int], fps: Double, scores: [[Double]]? = nil) -> [SmallPhase] {
    var result: [SmallPhase] = []
    var start = 0
    while start < labels.count {
      var end = start + 1
      while end < labels.count && labels[end] == labels[start] { end += 1 }
      let state = labels[start]
      let meanScore: Double? = scores.map { all in
        pairwiseSum(all[start..<end].map { $0[state] }[...]) / Double(end - start)
      }
      result.append(SmallPhase(
        label: classes[state],
        startFrame: start + 1,
        endFrame: end,
        startSec: Double(start) / fps,
        endSec: Double(end) / fps,
        durationSec: Double(end - start) / fps,
        meanScore: meanScore))
      start = end
    }
    return result
  }

  public static func assembleRallies(_ phases: [SmallPhase], durationSec: Double) -> [RecognizedRally] {
    var result: [RecognizedRally] = []
    var currentStart: Double?
    var currentEnd = 0.0
    var currentPhases: [SmallPhase] = []

    func finish() {
      guard let start = currentStart else { return }
      let hasServe = currentPhases.contains { $0.label == "serve" }
      let hasPlay = currentPhases.contains { $0.label == "play" }
      let kind = hasServe && hasPlay ? "serve_and_play" : hasServe ? "serve_only" : "play_only"
      result.append(RecognizedRally(
        rallyID: result.count + 1,
        startSec: start,
        endSec: currentEnd,
        durationSec: currentEnd - start,
        phases: currentPhases,
        hasServe: hasServe,
        hasPlay: hasPlay,
        kind: kind,
        touchesVideoStart: start <= 1e-7,
        touchesVideoEnd: currentEnd >= durationSec - 1e-7))
      currentStart = nil
      currentPhases = []
    }

    for phase in phases {
      if phase.label == "other" {
        finish()
        continue
      }
      if currentStart != nil && (phase.label == "serve" || phase.startSec > currentEnd + 1e-7) {
        finish()
      }
      if currentStart == nil {
        currentStart = phase.startSec
      }
      currentEnd = phase.endSec
      currentPhases.append(phase)
    }
    finish()
    return result
  }

  /// Balanced Viterbi decoding + rally assembly for N x 3 softmax scores sampled at `fps`.
  public func recognize(_ scores: [[Double]], fps: Double = analysisFPS) throws -> RecognizedTimeline {
    let raw = try Self.validateAndNormalize(scores)
    if raw.isEmpty {
      return RecognizedTimeline(labels: [], segments: [], rallies: [])
    }
    let labels = try decodeLabels(raw, fps: fps)
    let phases = Self.segments(labels, fps: fps, scores: raw)
    let rallies = Self.assembleRallies(phases, durationSec: Double(labels.count) / fps)
    return RecognizedTimeline(labels: labels, segments: phases, rallies: rallies)
  }

  /// Bridge short mid-rally `other` gaps when play resumes without a new serve.
  public static func mergeSplitRallies(
    _ rawRallies: [RecognizedRally],
    maxGapSeconds: Double = splitMergeMaxGapSeconds
  ) -> [RecognizedRally] {
    guard !rawRallies.isEmpty else { return [] }
    var merged: [RecognizedRally] = []
    merged.reserveCapacity(rawRallies.count)
    for rally in rawRallies {
      if maxGapSeconds > 0.0,
        !merged.isEmpty,
        rally.kind == "play_only"
      {
        let gap = rally.startSec - merged[merged.count - 1].endSec
        if gap >= -1e-9 && gap <= maxGapSeconds + 1e-9 {
          var previous = merged[merged.count - 1]
          previous.endSec = rally.endSec
          previous.durationSec = previous.endSec - previous.startSec
          previous.phases.append(contentsOf: rally.phases)
          previous.hasPlay = true
          previous.kind = previous.hasServe ? "serve_and_play" : "play_only"
          previous.touchesVideoEnd = rally.touchesVideoEnd
          merged[merged.count - 1] = previous
          continue
        }
      }
      merged.append(rally)
    }
    return merged
  }

  /// Split-rally merge, filtering, and default clip intervals; C5 by default, C3 with a 2.5 s lead.
  public static func c3Clips(
    _ rawRallies: [RecognizedRally], duration: Double, maxServeLead: Double = maxServeLeadSeconds
  ) -> [C3Clip] {
    let inBounds = rawRallies.filter { $0.startSec < duration }
    var clips: [C3Clip] = []
    for rally in mergeSplitRallies(inBounds, maxGapSeconds: splitMergeMaxGapSeconds) {
      let start = max(0.0, rally.startSec)
      let end = min(duration, rally.endSec)
      guard end > start else { continue }
      let playPhases = rally.phases.filter {
        $0.label == "play" && min(end, $0.endSec) > max(start, $0.startSec)
      }
      var playSeconds = 0.0
      for phase in playPhases {
        playSeconds += min(end, phase.endSec) - max(start, phase.startSec)
      }
      let clipStart: Double
      switch rally.kind {
      case "serve_only":
        guard keepServeOnly else { continue }
        clipStart = max(start, end - maxServeLead)
      case "serve_and_play":
        guard playSeconds + 1e-9 >= minPlayWithServeSeconds, let firstPlay = playPhases.first else { continue }
        clipStart = max(start, max(start, firstPlay.startSec) - maxServeLead)
      case "play_only":
        guard playSeconds + 1e-9 >= minPlayWithoutServeSeconds else { continue }
        clipStart = max(0.0, start - fallbackLeadSeconds)
      default:
        continue
      }
      clips.append(C3Clip(
        rallyID: rally.rallyID,
        kind: rally.kind,
        startSec: clipStart,
        endSec: min(duration, end + postRollSeconds),
        playDurationSec: playSeconds))
    }
    return clips
  }

  /// Merge overlapping or touching export intervals within `tolerance` seconds.
  public static func mergeIntervals(
    _ intervals: [(Double, Double)],
    tolerance: Double = mergeToleranceSeconds
  ) -> [(Double, Double)] {
    guard !intervals.isEmpty else { return [] }
    let ordered = intervals.sorted { $0.0 != $1.0 ? $0.0 < $1.0 : $0.1 < $1.1 }
    var merged: [(Double, Double)] = [ordered[0]]
    for (start, end) in ordered.dropFirst() {
      let last = merged[merged.count - 1]
      if start <= last.1 + tolerance {
        merged[merged.count - 1] = (last.0, max(last.1, end))
      } else {
        merged.append((start, end))
      }
    }
    return merged
  }

  /// Clip raw segments to media duration and apply the split merge, filtering, and C5 default clip
  /// bounds (`max(S, T - 1.5)` for serve-and-play).
  public static func ttcutRallies(
    _ recognized: RecognizedTimeline,
    duration: Double,
    maxServeLead: Double = maxServeLeadSeconds
  ) -> (segments: [SmallPhase], rallies: [FastRally]) {
    func clipped(_ values: [SmallPhase], lower: Double = 0.0, upper: Double = duration) -> [SmallPhase] {
      values.compactMap { phase in
        let start = max(lower, phase.startSec)
        let end = min(upper, phase.endSec)
        guard end > start else { return nil }
        if start == phase.startSec && end == phase.endSec { return phase }
        var item = phase
        item.startSec = start
        item.endSec = end
        item.durationSec = end - start
        return item
      }
    }

    let inBounds = recognized.rallies.filter { $0.startSec < duration }
    var rallies: [FastRally] = []
    for source in mergeSplitRallies(inBounds, maxGapSeconds: splitMergeMaxGapSeconds) {
      let start = max(0.0, source.startSec)
      let end = min(duration, source.endSec)
      guard end > start else { continue }
      let phases = clipped(source.phases, lower: start, upper: end)
      let playPhases = phases.filter { $0.label == "play" }
      var playSeconds = 0.0
      for phase in playPhases {
        playSeconds += phase.durationSec
      }
      let clipStart: Double
      switch source.kind {
      case "serve_only":
        guard keepServeOnly else { continue }
        clipStart = max(start, end - maxServeLead)
      case "serve_and_play":
        guard playSeconds + 1e-9 >= minPlayWithServeSeconds, let firstPlay = playPhases.first else { continue }
        clipStart = max(start, firstPlay.startSec - maxServeLead)
      case "play_only":
        guard playSeconds + 1e-9 >= minPlayWithoutServeSeconds else { continue }
        clipStart = max(0.0, start - fallbackLeadSeconds)
      default:
        continue
      }
      let clipEnd = min(duration, end + postRollSeconds)
      let index = rallies.count + 1
      rallies.append(FastRally(
        id: String(format: "rally_%03d", index),
        index: index,
        sourceRallyID: source.rallyID,
        startTimeSeconds: start,
        endTimeSeconds: end,
        kind: source.kind,
        hasServe: source.hasServe,
        hasPlay: source.hasPlay,
        touchesVideoStart: source.touchesVideoStart,
        touchesVideoEnd: source.touchesVideoEnd,
        phases: phases,
        defaultClipStartTimeSeconds: clipStart,
        defaultClipEndTimeSeconds: clipEnd))
    }
    return (clipped(recognized.segments), rallies)
  }
}
