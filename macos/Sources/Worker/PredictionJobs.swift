import Foundation
import TTNative
import TTcutCore

struct PredictionJob: Sendable {
  var frames: [PreparedFrame]
  var channels: [Int]
  var targets: [PreparedFrame]
  var resetPrevious: Bool = false
  var progressIndex: Int
}

struct FastBatch: Sendable {
  var pixels: [Float]
  var count: Int
}

/// Bounded producer queue for fast-mode 6 Hz MobileNetV4 batches so FFmpeg decoding/filtering
/// and Core ML Neural Engine inference overlap with bounded memory and deterministic order.
final class FastBatchJobs: @unchecked Sendable {
  private let condition = NSCondition()
  private let completed = DispatchSemaphore(value: 0)
  private var batches: [FastBatch] = []
  private var stopped = false
  private var finished = false
  private var failure: Error?

  private final class SampledReader: @unchecked Sendable {
    let handle: OpaquePointer
    init(_ handle: OpaquePointer) { self.handle = handle }
    deinit { tt_reader_close(handle) }
  }

  init(video: VideoInfo, view: FastView, batchSize: Int) throws {
    guard
      let handle = tt_reader_open_sampled(
        video.path, Int32(video.rotation), video.hdr == .sdr ? 0 : 1, video.fps, 6, view == .fullFrame ? 1 : 0)
    else { throw nativeError() }
    let reader = SampledReader(handle)
    let frameValues = 3 * view.inputHeight * view.inputWidth
    DispatchQueue(label: "ttcut.fast.decode", qos: .userInitiated).async {
      defer {
        self.condition.lock()
        self.finished = true
        self.condition.broadcast()
        self.condition.unlock()
        self.completed.signal()
      }
      do {
        var frame = TTFrame()
        var buffer = [Float](repeating: 0, count: batchSize * frameValues)
        var count = 0
        while true {
          let status = tt_reader_next(reader.handle, &frame)
          if status < 0 { throw nativeError() }
          if status == 0 { break }
          let prepStatus = buffer.withUnsafeMutableBufferPointer { dst in
            tt_prepare_mobilenet_v4(&frame, dst.baseAddress!.advanced(by: count * frameValues))
          }
          guard prepStatus == 0 else { throw nativeError() }
          count += 1
          if count == batchSize {
            guard self.push(FastBatch(pixels: buffer, count: count)) else { return }
            buffer = [Float](repeating: 0, count: batchSize * frameValues)
            count = 0
          }
        }
        if count > 0 {
          _ = self.push(FastBatch(pixels: buffer, count: count))
        }
      } catch {
        self.condition.lock(); self.failure = error; self.condition.unlock()
      }
    }
  }

  private func push(_ batch: FastBatch) -> Bool {
    condition.lock(); defer { condition.unlock() }
    while batches.count >= 3 && !stopped { condition.wait() }
    guard !stopped else { return false }
    batches.append(batch); condition.broadcast(); return true
  }

  func next() throws -> FastBatch? {
    condition.lock(); defer { condition.unlock() }
    while batches.isEmpty && !finished && !stopped { condition.wait() }
    if let failure { throw failure }
    guard !batches.isEmpty else { return nil }
    let batch = batches.removeFirst(); condition.broadcast(); return batch
  }

  func close() {
    condition.lock(); stopped = true; batches.removeAll(); condition.broadcast(); condition.unlock()
    completed.wait()
  }
}

/// Four queued windows plus four in-flight predictions. The producer owns the
/// decoder; all queue state is protected by condition. No frame dropping.
final class PredictionJobs: @unchecked Sendable {
  private let condition = NSCondition()
  private let completed = DispatchSemaphore(value: 0)
  private var jobs: [PredictionJob] = []
  private var stopped = false
  private var finished = false
  private var failure: Error?

  init(video: VideoInfo, roi: AnalysisROI, intervals: [CutRange]?, videoToolbox: Bool) throws {
    let decoder = try Decoder(video, videoToolbox: videoToolbox)
    DispatchQueue(label: "ttcut.fp16.decode", qos: .userInitiated).async {
      defer {
        self.condition.lock()
        self.finished = true
        self.condition.broadcast()
        self.condition.unlock()
        self.completed.signal()
      }
      do {
        if let intervals {
          var currentInterval: Int?
          func enqueue(_ a: PreparedFrame, _ b: PreparedFrame, _ c: PreparedFrame) -> Bool {
            let index = intervals.firstIndex { b.time >= $0.start && b.time <= $0.end }
            let reset = index != currentInterval
            currentInterval = index
            return self.push(PredictionJob(
              frames: index == nil ? [] : [a,b,c], channels: index == nil ? [] : [1],
              targets: index == nil ? [] : [b], resetPrevious: reset, progressIndex: b.index))
          }
          if let first = try decoder.prepare(roi) {
            if var center = try decoder.prepare(roi) {
              var older = first
              guard enqueue(first, first, center) else { return }
              while let next = try autoreleasepool(invoking: { try decoder.prepare(roi) }) {
                guard enqueue(older, center, next) else { return }
                older = center
                center = next
              }
              _ = enqueue(older, center, center)
            } else { _ = enqueue(first, first, first) }
          }
        } else {
          var frames: [PreparedFrame] = []
          while let frame = try autoreleasepool(invoking: { try decoder.prepare(roi) }) {
            frames.append(frame)
            if frames.count == 3 {
              guard self.push(PredictionJob(frames: frames, channels: [0,1,2], targets: frames, progressIndex: frame.index)) else { return }
              frames.removeAll(keepingCapacity: true)
            }
          }
          if let last = frames.last {
            let targets = frames
            while frames.count < 3 { frames.append(last) }
            _ = self.push(PredictionJob(frames: frames, channels: Array(0..<targets.count), targets: targets, progressIndex: last.index))
          }
        }
      } catch {
        self.condition.lock(); self.failure = error; self.condition.unlock()
      }
    }
  }

  private func push(_ job: PredictionJob) -> Bool {
    condition.lock(); defer { condition.unlock() }
    while jobs.count >= 4 && !stopped { condition.wait() }
    guard !stopped else { return false }
    jobs.append(job); condition.broadcast(); return true
  }

  func next() throws -> PredictionJob? {
    condition.lock(); defer { condition.unlock() }
    while jobs.isEmpty && !finished && !stopped { condition.wait() }
    if let failure { throw failure }
    guard !jobs.isEmpty else { return nil }
    let job = jobs.removeFirst(); condition.broadcast(); return job
  }

  func close() {
    condition.lock(); stopped = true; jobs.removeAll(); condition.broadcast(); condition.unlock()
    completed.wait()
  }
}
