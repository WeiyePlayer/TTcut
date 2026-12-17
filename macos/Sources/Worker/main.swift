import CoreML
import Foundation
import TTNative
import TTcutCore

func nativeError() -> TTError { TTError("NATIVE_MEDIA_ERROR", String(cString: tt_last_error())) }

struct PreparedFrame: Sendable {
  var index: Int
  var time: Double
  var pixels: [Float]
}

private struct VideoToolboxFailure: Error {
  let reason: TTError
}

final class Decoder {
  let handle: OpaquePointer
  let video: VideoInfo
  private static func readerError() -> Error {
    let error = nativeError()
    if tt_last_error_is_hardware_decode() != 0 { return VideoToolboxFailure(reason: error) }
    return error
  }
  init(_ video: VideoInfo, videoToolbox: Bool = false) throws {
    self.video = video
    guard
      let handle = tt_reader_open(
        video.path, Int32(video.rotation), video.hdr == .sdr ? 0 : 1, video.fps, videoToolbox ? 1 : 0)
    else { throw Self.readerError() }
    self.handle = handle
  }
  deinit { tt_reader_close(handle) }
  func next() throws -> TTFrame? {
    var frame = TTFrame()
    let status = tt_reader_next(handle, &frame)
    if status < 0 { throw Self.readerError() }
    guard status > 0 else { return nil }
    guard frame.width == video.width, frame.height == video.height else {
      throw TTError("DECODED_DIMENSIONS_CHANGED")
    }
    return frame
  }
  func sample(at time: Double) throws -> TTFrame {
    guard tt_reader_seek(handle, time) == 0 else { throw nativeError() }
    for _ in 0..<max(1, Int(ceil(video.fps * 10))) {
      guard var frame = try next() else { throw TTError("AUTO_CALIBRATION_SEEK_EOF") }
      if frame.time + 0.5 / video.fps < time { continue }
      guard abs(frame.time - time) <= max(2 / video.fps, 0.05) else {
        throw TTError("AUTO_CALIBRATION_SEEK_OVERSHOT")
      }
      frame.index = Int64((frame.time * video.fps).rounded(.toNearestOrEven))
      return frame
    }
    throw TTError("AUTO_CALIBRATION_SEEK_LIMIT")
  }
  func prepare(_ roi: AnalysisROI) throws -> PreparedFrame? {
    guard var frame = try next() else { return nil }
    var pixels = [Float](repeating: 0, count: roi.modelWidth * roi.modelHeight * 3)
    let status = tt_prepare_blurball(
      &frame, Int32(roi.x), Int32(roi.y), Int32(roi.width), Int32(roi.height),
      Int32(roi.modelWidth), Int32(roi.modelHeight), &pixels)
    if status != 0 { throw nativeError() }
    return PreparedFrame(index: Int(frame.index), time: frame.time, pixels: pixels)
  }
}

final class Inference {
  let model: MLModel
  init(directory: String, name: String, units: MLComputeUnits) throws {
    let config = MLModelConfiguration()
    config.computeUnits = units
    let root = URL(fileURLWithPath: directory)
    let compiled = root.appendingPathComponent(name + ".mlmodelc")
    guard FileManager.default.fileExists(atPath: compiled.path) else {
      throw TTError("MODEL_MISSING", compiled.path)
    }
    model = try MLModel(contentsOf: compiled, configuration: config)
  }
  func predict(_ values: [Float], shape: [Int]) throws -> MLMultiArray {
    let array = try MLMultiArray(shape: shape.map(NSNumber.init), dataType: .float32)
    guard array.count == values.count else { throw TTError("MODEL_INPUT_SHAPE") }
    values.withUnsafeBufferPointer {
      array.dataPointer.copyMemory(from: $0.baseAddress!, byteCount: values.count * 4)
    }
    let provider = try MLDictionaryFeatureProvider(dictionary: [
      "frames": MLFeatureValue(multiArray: array)
    ])
    guard
      let output = try model.prediction(from: provider).featureValue(for: "heatmaps")?
        .multiArrayValue
    else { throw TTError("MODEL_OUTPUT_MISSING") }
    return output
  }
  func predictAsync(_ values: [Float], shape: [Int]) async throws -> MLMultiArray {
    let array = try MLMultiArray(shape: shape.map(NSNumber.init), dataType: .float32)
    guard array.count == values.count else { throw TTError("MODEL_INPUT_SHAPE") }
    values.withUnsafeBufferPointer {
      array.dataPointer.copyMemory(from: $0.baseAddress!, byteCount: values.count * 4)
    }
    let provider = try MLDictionaryFeatureProvider(dictionary: [
      "frames": MLFeatureValue(multiArray: array)
    ])
    guard
      let output = try await model.prediction(from: provider).featureValue(for: "heatmaps")?
        .multiArrayValue
    else { throw TTError("MODEL_OUTPUT_MISSING") }
    return output
  }
  static func plane(_ output: MLMultiArray, channel: Int) throws -> (
    pixels: [Float], width: Int, height: Int
  ) {
    let shape = output.shape.map(\.intValue)
    let strides = output.strides.map(\.intValue)
    guard shape.count == 4, shape[0] == 1, channel >= 0, channel < shape[1],
      output.dataType == .float32
    else { throw TTError("MODEL_OUTPUT_SHAPE") }
    let pointer = output.dataPointer.assumingMemoryBound(to: Float.self)
    var pixels = [Float](repeating: 0, count: shape[2] * shape[3])
    for y in 0..<shape[2] {
      for x in 0..<shape[3] {
        pixels[y * shape[3] + x] = pointer[channel * strides[1] + y * strides[2] + x * strides[3]]
      }
    }
    return (pixels, shape[3], shape[2])
  }
}

final class Worker {
  let request: AnalysisRequest
  init(_ request: AnalysisRequest) { self.request = request }
  func emit(_ event: WorkerEvent) {
    do {
      var data = try JSONEncoder().encode(event)
      data.append(10)
      try FileHandle.standardOutput.write(contentsOf: data)
    } catch { exit(74) }
  }
  func progress(_ stage: String, _ current: Int, _ total: Int) {
    var event = WorkerEvent(type: "progress", taskID: request.taskID)
    event.stage = stage
    event.current = current
    event.total = total
    emit(event)
  }
  func calibrate() throws -> (Calibration, [TableSample]) {
    progress("table_model", 0, 1)
    let predictor = try Inference(
      directory: request.modelsDirectory, name: "Table", units: .cpuOnly)
    let decoder = try Decoder(request.video)
    let video = request.video
    let count = video.frameCount ?? Int(ceil(video.duration * video.fps))
    let ratios = [0.05, 0.14, 0.23, 0.32, 0.41, 0.50, 0.59, 0.68, 0.77, 0.86, 0.95]
    var samples: [TableSample] = []
    var candidateSamples: [TableCandidateSample] = []
    var sampledFrameIndices = Set<Int>()
    var sampledTimestamps = Set<Int64>()
    progress("table_sampling", 0, ratios.count)
    progress("table_inference", 0, ratios.count)
    for (index, ratio) in ratios.enumerated() {
      let target: Double
      if !video.variableFrameRate, count > 0 {
        let frameIndex = Int((Double(count - 1) * ratio).rounded(.toNearestOrEven))
        target = Double(frameIndex) / video.fps
      } else {
        target = video.duration * ratio
      }
      var frame = try decoder.sample(at: max(0, target))
      guard frame.time.isFinite,
        sampledFrameIndices.insert(Int(frame.index)).inserted,
        sampledTimestamps.insert(Int64((frame.time * 1_000_000).rounded())).inserted
      else {
        throw TTError(
          "AUTO_CALIBRATION_FAILED",
          "自动标定需要十一个不同的视频位置，请手动标定 / Manual calibration required")
      }
      progress("table_sampling", index + 1, ratios.count)
      var input = [Float](repeating: 0, count: 3 * 1600 * 896)
      guard tt_prepare_table(&frame, &input) == 0 else { throw nativeError() }
      let output = try predictor.predict(input, shape: [1, 3, 896, 1600])
      var points: [TableKeypoint] = []
      var candidates: [[TablePeakCandidate]] = []
      for channel in 0..<13 {
        let plane = try Inference.plane(output, channel: channel)
        let best = plane.pixels.indices.max { plane.pixels[$0] < plane.pixels[$1] }!
        let activation = Double(plane.pixels[best])
        let x = Double(
          (Float(best % plane.width) + 0.5) * Float(video.width) / Float(plane.width) - 0.5)
        let y = Double(
          (Float(best / plane.width) + 0.5) * Float(video.height) / Float(plane.height) - 0.5)
        points.append(
          TableKeypoint(
            index: channel, position: Point(x, y), activation: activation,
            valid: activation.isFinite && activation >= 0.1 && x >= 0 && x < Double(video.width)
              && y >= 0 && y < Double(video.height)))
        var peaks = [TTDetection](repeating: TTDetection(), count: 12)
        let peakCount = tt_table_peak_candidates(
          plane.pixels, Int32(plane.width), Int32(plane.height), Int32(video.width),
          Int32(video.height), 0.15, &peaks, Int32(peaks.count))
        guard peakCount >= 0 else { throw nativeError() }
        candidates.append(peaks.prefix(Int(peakCount)).map {
          TablePeakCandidate(point: Point($0.x, $0.y), activation: $0.confidence)
        })
      }
      let label = String(format: "sample_%02d", index + 1)
      samples.append(
        TableSample(
          label: label, time: frame.time, frameIndex: Int(frame.index), points: points))
      candidateSamples.append(TableCandidateSample(label: label, candidates: candidates))
      progress("table_inference", index + 1, ratios.count)
    }
    let consensus = try TableAggregation.calibration(
      candidateSamples, width: video.width, height: video.height)
    return (consensus.calibration, samples)
  }
  func trajectories(
    calibration: Calibration, predictor: Inference, threshold: Float, intervals: [CutRange]?,
    roi requestedROI: AnalysisROI? = nil, videoToolbox: Bool = false
  ) async throws -> [TrajectoryPoint] {
    let roi = try requestedROI ?? AnalysisROI(calibration: calibration)
    var points: [TrajectoryPoint] = []
    var previous: Point?
    let total = request.video.frameCount ?? Int(ceil(request.video.duration * request.video.fps))
    func consume(_ output: MLMultiArray, channels: [Int], targets: [PreparedFrame]) throws {
      for (channel, frame) in zip(channels, targets) {
        let plane = try Inference.plane(output, channel: channel)
        var detections = [TTDetection](repeating: TTDetection(), count: plane.width * plane.height)
        let count = tt_decode_heatmap(
          plane.pixels, Int32(plane.width), Int32(plane.height), threshold,
          Int32(roi.x), Int32(roi.y), Int32(roi.width), Int32(roi.height), &detections,
          Int32(detections.count))
        guard count >= 0 else { throw nativeError() }
        let candidates = detections.prefix(Int(count)).filter {
          previous == nil || previous!.distance(to: Point($0.x, $0.y)) < 100
        }
        if let selected = candidates.max(by: { $0.confidence < $1.confidence }) {
          previous = Point(selected.x, selected.y)
          points.append(
            TrajectoryPoint(
              frame: frame.index, time: frame.time,
              x: min(Double(request.video.width - 1), max(0, selected.x.rounded(.toNearestOrEven))),
              y: min(
                Double(request.video.height - 1), max(0, selected.y.rounded(.toNearestOrEven))),
              confidence: selected.confidence, visible: true))
        } else {
          previous = nil
          points.append(TrajectoryPoint(frame: frame.index, time: frame.time))
        }
      }
    }
    let source = try PredictionJobs(video: request.video, roi: roi, intervals: intervals, videoToolbox: videoToolbox)
    defer { source.close() }
    typealias Pending = (job: PredictionJob, task: Task<MLMultiArray?, Error>)
    var pending: [Pending] = []
    func submit() throws -> Bool {
      guard let job = try source.next() else { return false }
      let task = Task.detached(priority: .userInitiated) { () throws -> MLMultiArray? in
        try Task.checkCancellation()
        guard !job.channels.isEmpty else { return nil }
        return try await predictor.predictAsync(job.frames.flatMap(\.pixels), shape: [1,9,roi.modelHeight,roi.modelWidth])
      }
      pending.append((job, task))
      return true
    }
    do {
      for _ in 0..<4 { if try !submit() { break } }
      while !pending.isEmpty {
        try Task.checkCancellation()
        let first = pending.removeFirst()
        let output = try await first.task.value
        if first.job.resetPrevious { previous = nil }
        if let output {
          try autoreleasepool { try consume(output, channels: first.job.channels, targets: first.job.targets) }
        }
        let current = first.job.progressIndex + 1
        if current % 30 == 0 || current >= total {
          progress(intervals != nil ? "refinement_analysis" : request.mode == .twoStage ? "candidate_analysis" : "analysis", current, total)
        }
        _ = try submit()
      }
    } catch {
      pending.forEach { $0.task.cancel() }
      for item in pending { _ = await item.task.result }
      throw error
    }
    return points
  }
  /// Fast mode: 6 Hz center-4:3 340x255 MobileNetV4-Conv-Medium + Balanced Viterbi + C3.
  /// Sampling and preprocessing match worker/ttcut_worker/mobilenet_sampling.py byte for byte.
  func runFast() throws {
    guard let runtime = request.runtimeDirectory else { throw TTError("INVALID_REQUEST") }
    let video = request.video
    let unit = min(video.width / 4, video.height / 3)
    guard unit > 0 else {
      throw TTError("INVALID_VIDEO", "Video dimensions are too small for 4:3 center crop")
    }
    progress("load_model", 0, 1)
    let decoder = try MobileNetRallyDecoder(
      policyURL: URL(fileURLWithPath: runtime).appendingPathComponent("Policies")
        .appendingPathComponent(MobileNetRallyDecoder.policyFilename))
    let config = MLModelConfiguration()
    config.computeUnits = .cpuAndNeuralEngine
    let compiled = URL(fileURLWithPath: request.modelsDirectory).appendingPathComponent("MobileNetV4.mlmodelc")
    guard FileManager.default.fileExists(atPath: compiled.path) else { throw TTError("MODEL_MISSING", compiled.path) }
    let model = try MLModel(contentsOf: compiled, configuration: config)
    progress("load_model", 1, 1)
    guard
      let reader = tt_reader_open_sampled(video.path, Int32(video.rotation), video.hdr == .sdr ? 0 : 1, video.fps, 6)
    else { throw nativeError() }
    defer { tt_reader_close(reader) }
    let batchSize = 16
    let inputWidth = MobileNetRallyDecoder.inputWidth
    let inputHeight = MobileNetRallyDecoder.inputHeight
    let planeSize = inputHeight * inputWidth
    let frameValues = 3 * planeSize
    let streamDuration = (video.videoDuration ?? 0) > 0 ? min(video.videoDuration!, video.duration) : video.duration
    let total = max(1, Int(ceil(streamDuration * MobileNetRallyDecoder.analysisFPS)))
    var scores: [[Double]] = []
    var pending: [Float] = []
    var pendingCount = 0
    func flush() throws {
      guard pendingCount > 0 else { return }
      let input = try MLMultiArray(shape: [pendingCount, 3, inputHeight, inputWidth].map(NSNumber.init), dataType: .float32)
      let inputStrides = input.strides.map(\.intValue)
      if inputStrides == [frameValues, planeSize, inputWidth, 1] {
        pending.withUnsafeBufferPointer {
          input.dataPointer.copyMemory(from: $0.baseAddress!, byteCount: pending.count * MemoryLayout<Float>.size)
        }
      } else {
        let dst = input.dataPointer.assumingMemoryBound(to: Float.self)
        for b in 0..<pendingCount {
          let base = b * frameValues
          for c in 0..<3 {
            for y in 0..<inputHeight {
              let srcRow = base + c * planeSize + y * inputWidth
              let dstRow = b * inputStrides[0] + c * inputStrides[1] + y * inputStrides[2]
              for x in 0..<inputWidth {
                dst[dstRow + x * inputStrides[3]] = pending[srcRow + x]
              }
            }
          }
        }
      }
      let features = try MLDictionaryFeatureProvider(dictionary: ["frames": MLFeatureValue(multiArray: input)])
      guard let logits: MLMultiArray = try model.prediction(from: features).featureValue(for: "logits")?.multiArrayValue,
        logits.dataType == MLMultiArrayDataType.float32, logits.shape.map({ $0.intValue }) == [pendingCount, 3]
      else { throw TTError("MODEL_OUTPUT_SHAPE") }
      let strides = logits.strides.map { $0.intValue }
      let pointer = logits.dataPointer.assumingMemoryBound(to: Float.self)
      for row in 0..<pendingCount {
        let values = (0..<3).map { pointer[row * strides[0] + $0 * strides[1]] }
        guard values.allSatisfy({ $0.isFinite }) else { throw TTError("INFERENCE_ERROR", "Non-finite fast-mode scores") }
        // Single float32 softmax in fixed order [serve, play, other], matching Python worker.
        let top = values.max()!
        let exponent = values.map { expf($0 - top) }
        let sum = exponent[0] + exponent[1] + exponent[2]
        guard sum.isFinite, sum > 0 else { throw TTError("INFERENCE_ERROR", "Invalid fast-mode softmax sum") }
        let probs = exponent.map { Double($0 / sum) }
        let probSum = probs[0] + probs[1] + probs[2]
        guard probs.allSatisfy({ $0.isFinite }), abs(probSum - 1.0) <= 1e-4 else {
          throw TTError("INFERENCE_ERROR", "Invalid fast-mode probabilities")
        }
        scores.append(probs)
      }
      pending.removeAll(keepingCapacity: true)
      pendingCount = 0
      progress("analysis", scores.count, max(scores.count, total))
    }
    var frame = TTFrame()
    var buffer = [Float](repeating: 0, count: frameValues)
    while true {
      let status = tt_reader_next(reader, &frame)
      if status < 0 { throw nativeError() }
      if status == 0 { break }
      guard tt_prepare_mobilenet_v4(&frame, &buffer) == 0 else { throw nativeError() }
      pending.append(contentsOf: buffer)
      pendingCount += 1
      if pendingCount == batchSize { try autoreleasepool { try flush() } }
    }
    try flush()
    guard !scores.isEmpty else { throw TTError("VIDEO_NO_FRAMES", "No frames were decoded") }
    progress("postprocess", 0, 1)
    let recognized = try decoder.recognize(scores, fps: MobileNetRallyDecoder.analysisFPS)
    let (segments, rallies) = MobileNetRallyDecoder.ttcutRallies(recognized, duration: streamDuration)
    progress("postprocess", 1, 1)
    var event = WorkerEvent(type: "result", taskID: request.taskID)
    event.fastSegments = segments
    event.fastRallies = rallies
    let os = ProcessInfo.processInfo.operatingSystemVersion
    event.fastModel = FastModelInfo(
      computeUnits: "cpuAndNeuralEngine", precision: "float16", batchSize: batchSize,
      samplingFrameCount: scores.count, inputWidth: inputWidth, inputHeight: inputHeight,
      osVersion: "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
      preprocessing: video.hdr == .sdr ? MobileNetRallyDecoder.preprocessing : MobileNetRallyDecoder.hdrPreprocessing)
    emit(event)
  }
  func run() async throws {
    guard request.schemaVersion == 1, UUID(uuidString: request.taskID) != nil else {
      throw TTError("INVALID_REQUEST")
    }
    try request.video.validate()
    if request.operation == "analyze_fast" {
      try runFast()
      return
    }
    if request.operation == "calibrate" {
      let (calibration, samples) = try calibrate()
      var event = WorkerEvent(type: "result", taskID: request.taskID)
      event.calibration = calibration
      event.tableSamples = samples
      emit(event)
      return
    }
    guard request.operation == "analyze", let calibration = request.calibration else {
      throw TTError("CALIBRATION_REQUIRED")
    }
    try calibration.validate()
    let predictor = try Inference(
      directory: request.modelsDirectory, name: "BlurBall", units: .cpuAndNeuralEngine)
    let continuous = request.rallyRecognitionMethod == .continuousVisibility
    let baseROI = try AnalysisROI(calibration: calibration)
    let analysisROI = continuous
      ? baseROI.stabilizedForVisibility(
        sourceWidth: request.video.width, sourceHeight: request.video.height)
      : baseROI
    let useVideoToolbox = request.hardwareDecode == true && continuous
      && request.mode == .full && request.video.canAttemptHardwareDecode
    func firstPass(videoToolbox: Bool) async throws -> [TrajectoryPoint] {
      try await trajectories(
        calibration: calibration, predictor: predictor,
        threshold: Float(
          continuous ? VisibilityRallies.confidenceThreshold
            : request.mode == .twoStage ? request.stage1Confidence : request.confidence),
        intervals: nil, roi: analysisROI, videoToolbox: videoToolbox)
    }
    var points: [TrajectoryPoint]
    do {
      points = try await firstPass(videoToolbox: useVideoToolbox)
    } catch let failure as VideoToolboxFailure {
      try Task.checkCancellation()
      // Restart the whole pass so three-frame windows and trajectory state stay aligned.
      FileHandle.standardError.write(Data("TTcut videotoolbox: \(failure.reason.message). retry in software\n".utf8))
      points = try await firstPass(videoToolbox: false)
    }
    if continuous {
      let config = VisibilityMotionConfig(
        analysisWidthPixels: Double(analysisROI.width),
        analysisHeightPixels: Double(analysisROI.height),
        verticalExchangeEnabled: try VisibilityRallies.isEndOnTableView(calibration.points))
      let decisions = try SourceTimeRallies.detect(points, calibration: calibration, motionConfig: config)
      var event = WorkerEvent(type: "result", taskID: request.taskID)
      event.roi = analysisROI
      event.visibilityRallies = decisions.rallies
      event.bounceTimes = decisions.bounceTimes
      event.rallyTimebaseVersion = SourceTimeRallies.version
      event.observedPauses = decisions.pauses
      emit(event)
      return
    }
    var frames = try BounceDetector.detect(points, calibration: calibration)
    var rallies = RallyGrouping.group(bounceFrames: frames, points: points)
    if request.mode == .twoStage {
      let intervals = Segments.refinement(rallies, duration: request.video.duration)
      if !intervals.isEmpty {
        points = try await trajectories(
          calibration: calibration, predictor: predictor,
          threshold: Float(request.stage2Confidence), intervals: intervals, roi: analysisROI)
        frames = try BounceDetector.detect(points, calibration: calibration)
        rallies = RallyGrouping.group(bounceFrames: frames, points: points)
      } else {
        points = []
        frames = []
        rallies = []
      }
    }
    let set = Set(frames)
    var event = WorkerEvent(type: "result", taskID: request.taskID)
    event.roi = analysisROI
    event.rallies = rallies
    event.bounceTimes = points.filter { set.contains($0.frame) }.map(\.time).sorted()
    emit(event)
  }
}

var taskID = "unknown"
do {
  guard let line = readLine(), let data = line.data(using: .utf8), data.count <= 1_048_576 else {
    throw TTError("INVALID_REQUEST")
  }
  let request = try JSONDecoder().decode(AnalysisRequest.self, from: data)
  taskID = request.taskID
  try await Worker(request).run()
} catch {
  var event = WorkerEvent(type: "error", taskID: taskID)
  event.error = (error as? TTError) ?? TTError("ANALYSIS_FAILED", error.localizedDescription)
  if let data = try? JSONEncoder().encode(event) {
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
  }
  exit(1)
}
