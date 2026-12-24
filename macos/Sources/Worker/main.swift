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
    var frame = TTFrame()
    let limit = Int32(max(1, Int(ceil(video.fps * 10))))
    let status = tt_reader_next_at(handle, time - 1e-6, limit, &frame)
    if status == 0 { throw TTError("AUTO_CALIBRATION_SEEK_EOF") }
    if status == -2 { throw TTError("AUTO_CALIBRATION_SEEK_LIMIT") }
    if status < 0 { throw Self.readerError() }
    guard frame.width == video.width, frame.height == video.height else {
      throw TTError("DECODED_DIMENSIONS_CHANGED")
    }
    guard abs(frame.time - time) <= max(2 / video.fps, 0.05) else {
      throw TTError("AUTO_CALIBRATION_SEEK_OVERSHOT")
    }
    frame.index = Int64((frame.time * video.fps).rounded(.toNearestOrEven))
    return frame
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
  func predictAsync(_ frames: [PreparedFrame], shape: [Int]) async throws -> MLMultiArray {
    let array = try MLMultiArray(shape: shape.map(NSNumber.init), dataType: .float32)
    let total = frames.reduce(0) { $0 + $1.pixels.count }
    guard array.count == total else { throw TTError("MODEL_INPUT_SHAPE") }
    var dst = array.dataPointer.assumingMemoryBound(to: Float.self)
    for frame in frames {
      frame.pixels.withUnsafeBufferPointer {
        dst.update(from: $0.baseAddress!, count: frame.pixels.count)
      }
      dst = dst.advanced(by: frame.pixels.count)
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
  static func withPlane<T>(
    _ output: MLMultiArray, channel: Int, scratch: inout [Float],
    _ body: (UnsafePointer<Float>, Int, Int) throws -> T
  ) throws -> T {
    let shape = output.shape.map(\.intValue)
    let strides = output.strides.map(\.intValue)
    guard shape.count == 4, shape[0] == 1, channel >= 0, channel < shape[1],
      output.dataType == .float32
    else { throw TTError("MODEL_OUTPUT_SHAPE") }
    let height = shape[2]
    let width = shape[3]
    let pointer = output.dataPointer.assumingMemoryBound(to: Float.self)
    let channelBase = pointer.advanced(by: channel * strides[1])
    if strides[3] == 1 && strides[2] == width {
      return try body(channelBase, width, height)
    }
    let count = height * width
    if scratch.count != count { scratch = [Float](repeating: 0, count: count) }
    scratch.withUnsafeMutableBufferPointer { dst in
      if strides[3] == 1 {
        for y in 0..<height {
          dst.baseAddress!.advanced(by: y * width).update(from: channelBase.advanced(by: y * strides[2]), count: width)
        }
      } else {
        for y in 0..<height {
          let rowOffset = y * strides[2]
          let dstOffset = y * width
          for x in 0..<width {
            dst[dstOffset + x] = channelBase[rowOffset + x * strides[3]]
          }
        }
      }
    }
    return try scratch.withUnsafeBufferPointer { try body($0.baseAddress!, width, height) }
  }
}

/// Core ML TableNet D2 (`TableNetD2.mlmodelc`, FP32 CPU) on display-oriented decoded frames.
final class TableNetD2Runner {
  let model: MLModel
  let loadSeconds: Double
  init(directory: String) throws {
    let started = Date()
    let compiled = URL(fileURLWithPath: directory).appendingPathComponent(TableNetD2.modelName + ".mlmodelc")
    guard FileManager.default.fileExists(atPath: compiled.path) else { throw TTError("MODEL_MISSING", compiled.path) }
    let config = MLModelConfiguration()
    config.computeUnits = .cpuOnly
    model = try MLModel(contentsOf: compiled, configuration: config)
    loadSeconds = Date().timeIntervalSince(started)
  }
  static func values(_ array: MLMultiArray) throws -> [Float] {
    guard array.dataType == .float32 else { throw TTError("MODEL_OUTPUT_SHAPE") }
    let shape = array.shape.map(\.intValue)
    let strides = array.strides.map(\.intValue)
    let pointer = array.dataPointer.assumingMemoryBound(to: Float.self)
    var expectedStride = 1
    var dense = true
    for axis in stride(from: shape.count - 1, through: 0, by: -1) {
      if shape[axis] > 1 && strides[axis] != expectedStride { dense = false; break }
      expectedStride *= shape[axis]
    }
    var output = [Float](repeating: 0, count: array.count)
    if dense {
      output.withUnsafeMutableBufferPointer {
        $0.baseAddress!.update(from: pointer, count: array.count)
      }
    } else {
      // Row-major copy honouring the array's strides.
      for flat in 0..<array.count {
        var rest = flat
        var offset = 0
        for axis in stride(from: shape.count - 1, through: 0, by: -1) {
          offset += rest % shape[axis] * strides[axis]
          rest /= shape[axis]
        }
        output[flat] = pointer[offset]
      }
    }
    guard output.allSatisfy(\.isFinite) else { throw TTError("INFERENCE_ERROR", "TableNet D2 produced non-finite values") }
    return output
  }
  func predict(_ input: [Float], box: TableNetD2.Letterbox, width: Int, height: Int) throws -> TableNetD2.Prediction {
    let array = try MLMultiArray(
      shape: [1, 3, TableNetD2.inputHeight, TableNetD2.inputWidth].map(NSNumber.init), dataType: .float32)
    guard array.count == input.count else { throw TTError("MODEL_INPUT_SHAPE") }
    input.withUnsafeBufferPointer {
      array.dataPointer.copyMemory(from: $0.baseAddress!, byteCount: input.count * 4)
    }
    let output = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: [
      "frames": MLFeatureValue(multiArray: array)
    ]))
    func named(_ name: String) throws -> [Float] {
      guard let value = output.featureValue(for: name)?.multiArrayValue else { throw TTError("MODEL_OUTPUT_MISSING", name) }
      return try Self.values(value)
    }
    let heatmaps = try named("heatmaps")
    let visibility = try named("visibility")
    let presence = try named("presence")
    let truncation = try named("truncation")
    guard heatmaps.count == TableNetD2.keypointCount * TableNetD2.heatmapWidth * TableNetD2.heatmapHeight,
      visibility.count == 4, presence.count == 1, truncation.count == 1
    else { throw TTError("MODEL_OUTPUT_SHAPE") }
    return TableNetD2.predictFrame(
      heatmaps: heatmaps, visibility: visibility, presence: presence[0], truncation: truncation[0], box: box,
      width: width, height: height)
  }
}

/// Twelve D2 samples: requested/actual times, decode failures and preprocessed inputs.
struct TableNetD2Samples {
  var requested: [Double] = []
  var actual: [Double?] = []
  var decodeFailures: [String?] = []
  var inputs: [[Float]?] = []
  var predictions: [TableNetD2.Prediction?] = []
  var forwardSeconds: [Double?] = []
  var samplingSeconds = 0.0
  var inferenceSeconds = 0.0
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
  /// Decode the twelve display-oriented samples (`sample_times`) and preprocess them for D2.
  func sampleTableNetD2(progress report: (String, Int) -> Void) throws -> TableNetD2Samples {
    let video = request.video
    var samples = TableNetD2Samples()
    samples.requested = TableNetD2.sampleTimes(duration: video.duration)
    let box = TableNetD2.Letterbox(width: video.width, height: video.height)
    let started = Date()
    let decoder = try Decoder(video)
    var seen = Set<Int64>()
    report("table_sampling", 0)
    for (index, seconds) in samples.requested.enumerated() {
      var frame: TTFrame
      do {
        frame = try decoder.sample(at: seconds)
      } catch let error as TTError where error.code.hasPrefix("AUTO_CALIBRATION_SEEK") {
        samples.actual.append(nil)
        samples.decodeFailures.append("missing_frame")
        samples.inputs.append(nil)
        report("table_sampling", index + 1)
        continue
      }
      samples.actual.append(frame.time)
      // The same picture never votes twice.
      guard seen.insert(Int64((frame.time * 1_000_000).rounded())).inserted else {
        samples.decodeFailures.append("duplicate_pts")
        samples.inputs.append(nil)
        report("table_sampling", index + 1)
        continue
      }
      var input = [Float](repeating: 0, count: 3 * TableNetD2.inputWidth * TableNetD2.inputHeight)
      guard tt_prepare_tablenet_d2(
        &frame, Int32(box.thumbWidth), Int32(box.thumbHeight), box.scale, box.offsetX, box.offsetY, &input) == 0
      else { throw nativeError() }
      samples.decodeFailures.append(nil)
      samples.inputs.append(input)
      report("table_sampling", index + 1)
    }
    samples.samplingSeconds = Date().timeIntervalSince(started)
    return samples
  }

  func inferTableNetD2(
    _ samples: inout TableNetD2Samples, runner: TableNetD2Runner, progress report: (String, Int) -> Void
  ) throws {
    let video = request.video
    let box = TableNetD2.Letterbox(width: video.width, height: video.height)
    let started = Date()
    report("table_inference", 0)
    for (index, input) in samples.inputs.enumerated() {
      if let input {
        let forward = Date()
        samples.predictions.append(try runner.predict(input, box: box, width: video.width, height: video.height))
        samples.forwardSeconds.append(Date().timeIntervalSince(forward))
      } else {
        samples.predictions.append(nil)
        samples.forwardSeconds.append(nil)
      }
      report("table_inference", index + 1)
    }
    samples.inferenceSeconds = Date().timeIntervalSince(started)
  }

  /// Standard mode: TableNet D2 on twelve samples, median of mutually consistent frames.
  func calibrate() throws -> (Calibration, TableNetD2.NativeTableAnalysis) {
    progress("table_model", 0, 1)
    let runner = try TableNetD2Runner(directory: request.modelsDirectory)
    progress("table_model", 1, 1)
    let count = TableNetD2.sampleCount
    var samples = try sampleTableNetD2 { progress($0, $1, count) }
    try inferTableNetD2(&samples, runner: runner) { progress($0, $1, count) }
    let video = request.video
    switch TableNetD2.aggregateCalibration(samples.predictions, width: video.width, height: video.height) {
    case .failure(let rejection):
      throw rejection.error
    case .success(let outcome):
      let consistent = Set(outcome.details.consistentFrames)
      let records = (0..<count).map { index in
        TableNetD2.SampleRecord(
          index: index, requestedTimeSeconds: samples.requested[index], actualTimeSeconds: samples.actual[index],
          decodeFailure: samples.decodeFailures[index], prediction: samples.predictions[index],
          forwardSeconds: samples.forwardSeconds[index], consistent: consistent.contains(index))
      }
      let analysis = TableNetD2.NativeTableAnalysis(
        hdr: video.hdr != .sdr, sampling: records,
        aggregation: TableNetD2.Aggregation(
          reliableCount: outcome.details.reliableCount, consistentCount: outcome.details.consistentCount,
          tolerancePixels: outcome.details.tolerancePixels, corners: outcome.corners.map { [$0.x, $0.y] }))
      return (Calibration(width: video.width, height: video.height, points: outcome.corners), analysis)
    }
  }

  /// Fast mode: choose the rally-model view once for the whole video.
  func selectView() throws -> TableNetD2.ViewSelection {
    let video = request.video
    let total = 2 * TableNetD2.sampleCount
    progress("view_selection", 0, total)
    if TableNetD2.cropEqualsFrame(width: video.width, height: video.height) {
      progress("view_selection", total, total)
      return TableNetD2.cropEqualsFrameSelection(width: video.width, height: video.height)
    }
    // A missing or unloadable model is a component error, never a silent fallback.
    let runner = try TableNetD2Runner(directory: request.modelsDirectory)
    var model = TableNetD2.ViewModel()
    model.modelFilename = TableNetD2.modelName + ".mlmodelc"
    var timing = TableNetD2.ViewTiming(modelLoadSeconds: runner.loadSeconds)
    func staged(_ stage: String, _ current: Int) {
      progress("view_selection", (stage == "table_sampling" ? 0 : TableNetD2.sampleCount) + current, total)
    }
    var samples = TableNetD2Samples()
    do {
      samples = try sampleTableNetD2(progress: staged)
      timing.samplingSeconds = samples.samplingSeconds
      try inferTableNetD2(&samples, runner: runner, progress: staged)
      timing.inferenceSeconds = samples.inferenceSeconds
    } catch {
      // One bad video keeps the safe full frame, records why and keeps all twelve positions.
      progress("view_selection", total, total)
      var failed = TableNetD2.emptySelection(
        width: video.width, height: video.height, view: FastView.fullFrame.rawValue, reason: "inference_error")
      failed.model = model
      failed.timing = timing
      let requested = TableNetD2.sampleTimes(duration: video.duration)
      failed.samples = (0..<TableNetD2.sampleCount).map { index in
        TableNetD2.ViewSample(
          index: index, requestedTimeSeconds: requested[index],
          actualTimeSeconds: samples.actual.indices.contains(index) ? samples.actual[index] : nil,
          reliable: false, failureReason: "inference_error")
      }
      let message = (error as? TTError).map { "\($0.code): \($0.message)" } ?? "\(error)"
      failed.error = String(message.prefix(2000))
      return failed
    }
    progress("view_selection", total, total)
    var decision = TableNetD2.selectView(samples.predictions, width: video.width, height: video.height)
    decision.samples = TableNetD2.viewSamples(
      decision.samples, requested: samples.requested, actual: samples.actual, decodeFailures: samples.decodeFailures)
    decision.model = model
    decision.timing = timing
    return decision
  }
  func trajectories(
    calibration: Calibration, predictor: Inference, threshold: Float, intervals: [CutRange]?,
    roi requestedROI: AnalysisROI? = nil, videoToolbox: Bool = false
  ) async throws -> [TrajectoryPoint] {
    let roi = try requestedROI ?? AnalysisROI(calibration: calibration)
    var points: [TrajectoryPoint] = []
    var previous: Point?
    let total = request.video.frameCount ?? Int(ceil(request.video.duration * request.video.fps))
    points.reserveCapacity(max(0, total))
    var detections = [TTDetection](repeating: TTDetection(), count: roi.modelWidth * roi.modelHeight)
    var planeScratch: [Float] = []
    func consume(_ output: MLMultiArray, channels: [Int], targets: [PreparedFrame]) throws {
      for (channel, frame) in zip(channels, targets) {
        let count = try Inference.withPlane(output, channel: channel, scratch: &planeScratch) { pixels, width, height in
          let required = width * height
          if detections.count < required {
            detections = [TTDetection](repeating: TTDetection(), count: required)
          }
          return tt_decode_heatmap(
            pixels, Int32(width), Int32(height), threshold,
            Int32(roi.x), Int32(roi.y), Int32(roi.width), Int32(roi.height), &detections,
            Int32(detections.count))
        }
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
        return try await predictor.predictAsync(job.frames, shape: [1,9,roi.modelHeight,roi.modelWidth])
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
  /// Fast mode: TableNet D2 chooses the centre 4:3 (340x255) or aspect-fit full frame (448x252)
  /// once per video, then 6 Hz Step 1250 MobileNetV4-Conv-Medium + Balanced Viterbi + C5.
  /// Sampling and preprocessing match worker/ttcut_worker/mobilenet_sampling.py byte for byte.
  func runFast() async throws {
    guard let runtime = request.runtimeDirectory else { throw TTError("INVALID_REQUEST") }
    let video = request.video
    let unit = min(video.width / 4, video.height / 3)
    guard unit > 0 else {
      throw TTError("INVALID_VIDEO", "Video dimensions are too small for 4:3 center crop")
    }
    let decoder = try MobileNetRallyDecoder(
      policyURL: URL(fileURLWithPath: runtime).appendingPathComponent("Policies")
        .appendingPathComponent(MobileNetRallyDecoder.policyFilename))
    let selection = try selectView()
    guard let view = FastView(rawValue: selection.view) else { throw TTError("INVALID_VIEW") }
    progress("load_model", 0, 1)
    let config = MLModelConfiguration()
    config.computeUnits = .cpuAndNeuralEngine
    let compiled = URL(fileURLWithPath: request.modelsDirectory).appendingPathComponent(view.modelName + ".mlmodelc")
    guard FileManager.default.fileExists(atPath: compiled.path) else { throw TTError("MODEL_MISSING", compiled.path) }
    let model = try MLModel(contentsOf: compiled, configuration: config)
    progress("load_model", 1, 1)
    let batchSize = 16
    let inputWidth = view.inputWidth
    let inputHeight = view.inputHeight
    let streamDuration = (video.videoDuration ?? 0) > 0 ? min(video.videoDuration!, video.duration) : video.duration
    let total = max(1, Int(ceil(streamDuration * MobileNetRallyDecoder.analysisFPS)))
    var scores: [[Double]] = []
    scores.reserveCapacity(total)
    let source = try FastBatchJobs(video: video, view: view, batchSize: batchSize)
    defer { source.close() }
    final class FastPredictor: @unchecked Sendable {
      let model: MLModel
      let inputHeight: Int
      let inputWidth: Int
      let planeSize: Int
      let frameValues: Int
      init(model: MLModel, inputHeight: Int, inputWidth: Int) {
        self.model = model
        self.inputHeight = inputHeight
        self.inputWidth = inputWidth
        self.planeSize = inputHeight * inputWidth
        self.frameValues = 3 * self.planeSize
      }
      func predict(_ batch: FastBatch) async throws -> [[Double]] {
        let count = batch.count
        let input = try MLMultiArray(shape: [count, 3, inputHeight, inputWidth].map(NSNumber.init), dataType: .float32)
        let inputStrides = input.strides.map(\.intValue)
        if inputStrides == [frameValues, planeSize, inputWidth, 1] {
          batch.pixels.withUnsafeBufferPointer {
            input.dataPointer.copyMemory(from: $0.baseAddress!, byteCount: count * frameValues * MemoryLayout<Float>.size)
          }
        } else {
          let dst = input.dataPointer.assumingMemoryBound(to: Float.self)
          for b in 0..<count {
            let base = b * frameValues
            for c in 0..<3 {
              for y in 0..<inputHeight {
                let srcRow = base + c * planeSize + y * inputWidth
                let dstRow = b * inputStrides[0] + c * inputStrides[1] + y * inputStrides[2]
                for x in 0..<inputWidth {
                  dst[dstRow + x * inputStrides[3]] = batch.pixels[srcRow + x]
                }
              }
            }
          }
        }
        let features = try MLDictionaryFeatureProvider(dictionary: ["frames": MLFeatureValue(multiArray: input)])
        guard let logits: MLMultiArray = try await model.prediction(from: features).featureValue(for: "logits")?.multiArrayValue,
          logits.dataType == MLMultiArrayDataType.float32, logits.shape.map({ $0.intValue }) == [count, 3]
        else { throw TTError("MODEL_OUTPUT_SHAPE") }
        let strides = logits.strides.map { $0.intValue }
        let pointer = logits.dataPointer.assumingMemoryBound(to: Float.self)
        var batchScores: [[Double]] = []
        batchScores.reserveCapacity(count)
        for row in 0..<count {
          let v0 = pointer[row * strides[0]]
          let v1 = pointer[row * strides[0] + strides[1]]
          let v2 = pointer[row * strides[0] + 2 * strides[1]]
          guard v0.isFinite, v1.isFinite, v2.isFinite else {
            throw TTError("INFERENCE_ERROR", "Non-finite fast-mode scores")
          }
          // Single float32 softmax in fixed order [serve, play, other], matching Python worker.
          let top = max(v0, max(v1, v2))
          let e0 = expf(v0 - top), e1 = expf(v1 - top), e2 = expf(v2 - top)
          let sum = e0 + e1 + e2
          guard sum.isFinite, sum > 0 else { throw TTError("INFERENCE_ERROR", "Invalid fast-mode softmax sum") }
          let p0 = Double(e0 / sum), p1 = Double(e1 / sum), p2 = Double(e2 / sum)
          let probSum = p0 + p1 + p2
          guard p0.isFinite, p1.isFinite, p2.isFinite, abs(probSum - 1.0) <= 1e-4 else {
            throw TTError("INFERENCE_ERROR", "Invalid fast-mode probabilities")
          }
          batchScores.append([p0, p1, p2])
        }
        return batchScores
      }
    }
    let predictor = FastPredictor(model: model, inputHeight: inputHeight, inputWidth: inputWidth)
    var inFlight: [Task<[[Double]], Error>] = []
    func submit() throws -> Bool {
      guard let batch = try source.next() else { return false }
      let task = Task.detached(priority: .userInitiated) { () throws -> [[Double]] in
        try Task.checkCancellation()
        return try await predictor.predict(batch)
      }
      inFlight.append(task)
      return true
    }
    do {
      for _ in 0..<4 { if try !submit() { break } }
      while !inFlight.isEmpty {
        try Task.checkCancellation()
        let batchScores = try await inFlight.removeFirst().value
        scores.append(contentsOf: batchScores)
        progress("analysis", scores.count, max(scores.count, total))
        _ = try submit()
      }
    } catch {
      inFlight.forEach { $0.cancel() }
      for task in inFlight { _ = await task.result }
      throw error
    }
    guard !scores.isEmpty else { throw TTError("VIDEO_NO_FRAMES", "No frames were decoded") }
    progress("postprocess", 0, 1)
    let recognized = try decoder.recognize(scores, fps: MobileNetRallyDecoder.analysisFPS)
    let (segments, rallies) = MobileNetRallyDecoder.ttcutRallies(recognized, duration: streamDuration)
    progress("postprocess", 1, 1)
    var event = WorkerEvent(type: "result", taskID: request.taskID)
    event.fastSegments = segments
    event.fastRallies = rallies
    let os = ProcessInfo.processInfo.operatingSystemVersion
    event.viewSelection = selection
    event.fastModel = FastModelInfo(
      computeUnits: "cpuAndNeuralEngine", precision: "float16", batchSize: batchSize,
      samplingFrameCount: scores.count, view: view, inputWidth: inputWidth, inputHeight: inputHeight,
      osVersion: "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
      preprocessing: view.preprocessing(hdr: video.hdr != .sdr))
    emit(event)
  }
  func run() async throws {
    guard request.schemaVersion == 1, UUID(uuidString: request.taskID) != nil else {
      throw TTError("INVALID_REQUEST")
    }
    try request.video.validate()
    if request.operation == "analyze_fast" {
      try await runFast()
      return
    }
    if request.operation == "calibrate" {
      let (calibration, analysis) = try calibrate()
      var event = WorkerEvent(type: "result", taskID: request.taskID)
      event.calibration = calibration
      event.tableAnalysis = analysis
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
