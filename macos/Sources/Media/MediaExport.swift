import Foundation
import TTcutCore

private final class SegmentProgressTracker: @unchecked Sendable {
  private let lock = NSLock()
  private var parts: [Double]
  private let totalSlots: Double
  private var reported = 0.0

  init(count: Int) {
    parts = [Double](repeating: 0, count: count)
    totalSlots = Double(count + 1)
  }

  func update(index: Int, value: Double) -> Double {
    lock.lock()
    defer { lock.unlock() }
    parts[index] = max(parts[index], min(1, max(0, value)))
    let sum = parts.reduce(0, +)
    reported = max(reported, sum / totalSlots)
    return reported
  }

  func concat(_ value: Double) -> Double {
    lock.lock()
    defer { lock.unlock() }
    let clamped = min(1, max(0, value))
    reported = max(reported, (Double(parts.count) + clamped) / totalSlots)
    return reported
  }
}

private final class HDRSideDataScan: @unchecked Sendable {
  private let lock = NSLock()
  private var found = false

  func inspect(_ line: String) {
    let name = line.lowercased()
    guard ["dovi", "dolby vision", "hdr", "mastering display", "content light"].contains(where: name.contains) else { return }
    lock.lock(); found = true; lock.unlock()
  }

  var hasHDR: Bool { lock.lock(); defer { lock.unlock() }; return found }
}

public struct ScoreboardOverlay: Codable, Sendable {
  public let x: Double
  public let y: Double
  public let scale: Double?
  public let imagePath: String
  public var style: String? = nil

  public var isValid: Bool {
    x.isFinite && y.isFinite && (0...1).contains(x) && (0...1).contains(y)
      && (scale == nil || (scale!.isFinite && (0.5...3).contains(scale!)))
      && !imagePath.isEmpty
      && (style == nil || ["classic", "classic-orange", "classic-green", "red-blue"].contains(style!))
  }
}

public struct MediaExporter: Sendable {
  public let paths: RuntimePaths
  public init(paths: RuntimePaths) { self.paths = paths }
  public static func decimal(_ value: Double) -> String {
    String(format: "%.9f", locale: Locale(identifier: "en_US_POSIX"), value)
  }
  public static func pixelFormat(_ video: VideoInfo) throws -> String {
    guard [8, 10].contains(video.bitDepth) else {
      throw TTError("BIT_DEPTH_UNSUPPORTED", "当前封装支持 8/10-bit；不能静默降低输入位深")
    }
    return "yuv\(video.chroma)p" + (video.bitDepth == 10 ? "10le" : "")
  }
  private static let minimumReorderedFrames = 5
  private struct ShortHEVCSegment: Error {}

  public static func encoding(
    _ video: VideoInfo, videoToolbox: Bool = false, disableBFrames: Bool = false
  ) throws -> [String] {
    try video.validateHDRExport()
    // A positive -bf allows VideoToolbox to choose its own frame reordering pattern.
    let hevc = video.outputCodec == "hevc"
    var args = videoToolbox
      ? ["-c:v", video.outputCodec + "_videotoolbox", "-allow_sw", "0",
         "-q:v", hevc ? "60" : "75", "-bf", hevc && !disableBFrames ? "2" : "0"]
      : ["-c:v", video.encoder, "-preset", "veryfast", "-crf", "18"]
    if videoToolbox && video.bitDepth == 10 {
      args += ["-pix_fmt", "p010le", "-profile:v", "main10"]
    } else {
      args += ["-pix_fmt", try pixelFormat(video)]
    }
    for (flag, value) in [
      ("-color_range", video.colorRange), ("-color_primaries", video.colorPrimaries),
      ("-color_trc", video.colorTransfer), ("-colorspace", video.colorSpace),
    ] {
      if let value { args += [flag, value] }
    }
    if videoToolbox {
      if hevc { args += ["-tag:v", "hvc1"] }
    } else if video.encoder == "libx265" {
      var options = ["log-level=error", "repeat-headers=1", "fps=" + video.frameRate]
      if video.hdr == .hdr10 { options += ["hdr10=1"] }
      if let display = video.masteringDisplay { options += ["master-display=" + display] }
      if let light = video.maxCLL { options += ["max-cll=" + light] }
      for (name, value) in [
        ("colorprim", video.colorPrimaries), ("transfer", video.colorTransfer),
        ("colormatrix", video.colorSpace),
      ] {
        if let value { options += [name + "=" + value] }
      }
      args += ["-x265-params", options.joined(separator: ":"), "-tag:v", "hvc1"]
    } else {
      args += ["-x264-params", "fps=" + video.frameRate]
    }
    if video.hasAudio {
      args += [
        "-c:a", "aac", "-b:a", String(max(128000, video.audioBitrate)), "-ar",
        String(video.audioSampleRate), "-ac", String(video.audioChannels),
      ]
    }
    args += [
      "-map_metadata", "0", "-metadata:s:v:0", "rotate=0", "-movflags", "+faststart+write_colr",
      "-fps_mode", video.variableFrameRate ? "vfr" : "cfr",
    ]
    if !video.variableFrameRate { args += ["-r", video.frameRate] }
    if video.variableFrameRate { args += ["-enc_time_base:v", "filter"] }
    return args
  }
  static func inputArguments(_ video: VideoInfo, seekStart: Double?) -> [String] {
    var args = ["-copyts"]
    if let seekStart, seekStart > 0 {
      // Input-side seeking lets FFmpeg jump to the preceding keyframe. Accurate transcoding then
      // discards frames before the absolute trim boundary while -copyts preserves source timestamps.
      args += ["-ss", Self.decimal(seekStart)]
    }
    return args + ["-i", video.path]
  }
  @discardableResult private func run(
    _ args: [String], duration: Double, progress: @escaping @Sendable (Double) -> Void
  ) async throws -> ProcessOutput {
    try await ProcessRunner.run(
      paths.ffmpeg,
      ["-hide_banner", "-nostdin", "-v", "error", "-y", "-progress", "pipe:1", "-nostats"] + args,
      onLine: { line in
        if line.hasPrefix("out_time_us="), let value = Double(line.dropFirst(12)) {
          progress(min(1, max(0, value / 1_000_000 / max(0.001, duration))))
        }
      })
  }
  /// Timestamp normalization uses a common video origin for both streams; resampling fills missing audio with silence.
  static func scoreboardFilter(video: VideoInfo, score: ScoreboardOverlay) -> String {
    // MediaProbe already returns display-oriented dimensions.
    let width = Double(video.width)
    let height = Double(video.height)
    let widthFraction = score.style == "red-blue" ? 0.21 : 0.28
    let boardWidth = max(1, Int((width * widthFraction * (score.scale ?? 1)).rounded()))
    let aspect = score.style == "red-blue" ? 1.46 : 5.2
    let boardHeight = min(Int(height), max(1, Int((Double(boardWidth) / aspect).rounded())))
    let x = Int((max(0, min(1 - Double(boardWidth) / width, score.x)) * width).rounded())
    let y = Int((max(0, min(1 - Double(boardHeight) / height, score.y)) * height).rounded())
    return "overlay=x=\(x):y=\(y):shortest=1:format=auto"
  }
  private static let filterRanges = ["tv": "limited", "limited": "limited", "mpeg": "limited", "pc": "full", "full": "full", "jpeg": "full"]
  private static let filterPrimaries: Set = [
    "bt709", "bt470m", "bt470bg", "smpte170m", "smpte240m", "film", "bt2020",
    "smpte428", "smpte431", "smpte432", "jedec-p22", "ebu3213",
  ]
  private static let filterTransfers: Set = [
    "bt709", "bt470m", "bt470bg", "smpte170m", "smpte240m", "linear", "log100",
    "log316", "iec61966-2-4", "bt1361e", "iec61966-2-1", "bt2020-10", "bt2020-12",
    "smpte2084", "smpte428", "arib-std-b67",
  ]
  private static let filterSpaces: Set = [
    "gbr", "bt709", "fcc", "bt470bg", "smpte170m", "smpte240m", "ycgco",
    "bt2020nc", "bt2020c", "smpte2085", "chroma-derived-nc", "chroma-derived-c", "ictcp",
  ]
  /// Encoders take color tags from the frames, and the decoder fills those from the
  /// bitstream. When the container says something else (an Android phone wrote
  /// `colr` transfer bt709 over an SPS saying smpte170m), stamp the container's
  /// values on the frames so the output keeps what the source declares.
  static func colorParams(_ video: VideoInfo) -> String? {
    var options = [String]()
    if let range = video.colorRange.flatMap({ filterRanges[$0] }) { options.append("range=" + range) }
    if let value = video.colorPrimaries, filterPrimaries.contains(value) { options.append("color_primaries=" + value) }
    if let value = video.colorTransfer, filterTransfers.contains(value) { options.append("color_trc=" + value) }
    if let value = video.colorSpace, filterSpaces.contains(value) { options.append("colorspace=" + value) }
    return options.isEmpty ? nil : "setparams=" + options.joined(separator: ":")
  }
  func filter(video: VideoInfo, ranges: [CutRange], normalizeFPS: Bool = false, scoreboards: [ScoreboardOverlay]? = nil, toneMapFilters: [String] = []) -> (
    String, [String]
  ) {
    let origin = Self.decimal(video.videoStart)
    let tags = Self.colorParams(video).map { "," + $0 } ?? ""
    var parts = [String]()
    var names = [String]()
    if ranges.count > 1 {
      parts.append(
        "[0:v:0]setpts=PTS-\(origin)/TB,split=\(ranges.count)"
          + ranges.indices.map { "[vs\($0)]" }.joined())
      if video.hasAudio {
        parts.append(
          "[0:a:0]asetpts=PTS-\(origin)/TB,asplit=\(ranges.count)"
            + ranges.indices.map { "[as\($0)]" }.joined())
      }
    }
    for (i, range) in ranges.enumerated() {
      let start = Self.decimal(range.start)
      let end = Self.decimal(range.end)
      let duration = Self.decimal(range.duration)
      let vinput = ranges.count > 1 ? "[vs\(i)]" : "[0:v:0]setpts=PTS-\(origin)/TB,"
      let ainput = ranges.count > 1 ? "[as\(i)]" : "[0:a:0]asetpts=PTS-\(origin)/TB,"
      let fps = normalizeFPS ? ",fps=\(video.frameRate)" : ""
      let color = toneMapFilters.isEmpty ? "" : "," + toneMapFilters.joined(separator: ",")
      let videoLabel = scoreboards == nil ? "v\(i)" : "vbase\(i)"
      parts.append(
        vinput + "trim=start=\(start):end=\(end),setpts=PTS-STARTPTS\(color)\(fps)\(scoreboards == nil ? tags : "")[\(videoLabel)]")
      if let scoreboards {
        parts.append("[vbase\(i)][\(i + 1):v:0]" + Self.scoreboardFilter(video: video, score: scoreboards[i]) + tags + "[v\(i)]")
      }
      if video.hasAudio {
        parts.append(
          ainput
            + "atrim=start=\(start):end=\(end),asetpts=PTS-\(start)/TB,aresample=async=1:first_pts=0,apad,atrim=duration=\(duration)[a\(i)]"
        )
      }
      names += ["[v\(i)]"] + (video.hasAudio ? ["[a\(i)]"] : [])
    }
    if ranges.count > 1 {
      parts.append(
        names.joined() + "concat=n=\(ranges.count):v=1:a=\(video.hasAudio ? 1:0)[vout]"
          + (video.hasAudio ? "[aout]" : ""))
      return (
        parts.joined(separator: ";"),
        ["-map", "[vout]"] + (video.hasAudio ? ["-map", "[aout]"] : [])
      )
    }
    return (
      parts.joined(separator: ";"), ["-map", "[v0]"] + (video.hasAudio ? ["-map", "[a0]"] : [])
    )
  }
  public func encode(
    video: VideoInfo, ranges: [CutRange], destination: URL, normalizeFPS: Bool = false,
    disableBFrames: Bool = false, videoToolbox: Bool = false,
    seekStart: Double? = nil,
    scoreboards: [ScoreboardOverlay]? = nil,
    colorPlan: ExportColorPlan? = nil,
    progress: @escaping @Sendable (Double) -> Void = { _ in }
  ) async throws {
    guard !ranges.isEmpty,
      ranges.allSatisfy({
        $0.start.isFinite && $0.end.isFinite && $0.start >= 0 && $0.end > $0.start
          && $0.end <= video.duration + 1e-6
      })
    else { throw TTError("INVALID_EXPORT_RANGES") }
    guard scoreboards == nil || (scoreboards!.count == ranges.count && scoreboards!.allSatisfy(\.isValid)) else {
      throw TTError("INVALID_SCOREBOARD")
    }
    try video.validate()
    var encodingVideo = colorPlan?.target ?? video
    if normalizeFPS {
      encodingVideo.frameRate = video.nominalFrameRate ?? video.frameRate
      encodingVideo.variableFrameRate = false
    }
    let (graph, maps) = filter(video: encodingVideo, ranges: ranges, normalizeFPS: normalizeFPS, scoreboards: scoreboards, toneMapFilters: colorPlan?.filters ?? [])
    let overlayInputs = scoreboards?.flatMap { ["-loop", "1", "-i", $0.imagePath] } ?? []
    let duration = ranges.reduce(0) { $0 + $1.duration }
    let shortHEVC = encodingVideo.outputCodec == "hevc"
      && (disableBFrames || (!videoToolbox && duration * video.fps < Double(Self.minimumReorderedFrames)))
    let end = "ceil(\(Self.decimal(duration))/TB)"
    // Without reordering, NEXT_PTS is the next display time. VideoToolbox may report
    // just one tick for the last VFR frame, shifting every subsequent clip earlier.
    let ticks = videoToolbox && shortHEVC && video.variableFrameRate
      ? "if(gt(NEXT_PTS,PTS),NEXT_PTS,\(end))-PTS" : "min(DURATION,\(end)-PTS)"
    let packetDuration = "setts=pts=PTS:dts=DTS:duration='max(1,\(ticks))'"
    let args =
      Self.inputArguments(video, seekStart: seekStart) + overlayInputs + ["-filter_complex", graph] + maps
      + (try Self.encoding(encodingVideo, videoToolbox: videoToolbox, disableBFrames: shortHEVC))
      + (shortHEVC && !videoToolbox ? ["-bf", "0"] : []) + ["-bsf:v", packetDuration, destination.path]
    do {
      let result = try await run(args, duration: duration, progress: progress)
      if colorPlan?.toneMapTransfer != nil, video.videoCodec == "hevc", (seekStart ?? 0) > 0,
        Self.missingParameterSets(result.stderr) {
        throw TTError("EXPORT_SEEK_DECODE_FAILED", result.stderr)
      }
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      let message = error.localizedDescription
      if colorPlan?.toneMapTransfer != nil, video.videoCodec == "hevc", (seekStart ?? 0) > 0,
        Self.missingParameterSets(message) {
        // Some Dolby Vision MP4s keep SPS/PPS in the initial packets instead of
        // hvcC. Decode from the beginning while retaining this segment's exact
        // trim, color plan and export algorithm.
        try await encode(video: video, ranges: ranges, destination: destination,
          normalizeFPS: normalizeFPS, disableBFrames: disableBFrames,
          scoreboards: scoreboards, colorPlan: colorPlan, progress: progress)
        return
      }
      if colorPlan?.toneMapTransfer != nil,
        message.contains("No such filter") && (message.contains("zscale") || message.contains("tonemap")) {
        throw TTError("HDR_TONEMAP_UNAVAILABLE", "当前媒体组件缺少 HDR 色调映射能力，请转换源视频为 SDR BT.709 后重试")
      }
      throw error
    }
  }

  private static func missingParameterSets(_ message: String) -> Bool {
    message.range(of: #"(?:(?:PPS|SPS|VPS)[^\n]*(?:out of range|not available|missing|non-existing|does not exist)|(?:missing|non-existing)[^\n]*(?:PPS|SPS|VPS))"#,
      options: [.regularExpression, .caseInsensitive]) != nil
  }
  public func validate(
    _ url: URL, source: VideoInfo, duration: Double, segments: Int,
    requireSDRMetadata: Bool = false, checkReordering: Bool = false
  ) async throws -> VideoInfo {
    let info = try await MediaProbe(paths: paths).inspect(url)
    if checkReordering, let count = info.frameCount, count < Self.minimumReorderedFrames {
      throw ShortHEVCSegment()
    }
    if requireSDRMetadata && (info.hdr != .sdr || info.dolbyVision != nil || info.masteringDisplay != nil || info.maxCLL != nil) {
      throw TTError("EXPORT_HDR_MISMATCH", "SDR 输出仍包含 HDR 元数据")
    }
    if requireSDRMetadata {
      // HDR SEI can occur outside the probe's bounded sample windows. Stream
      // the small side-data names while decoding every output frame.
      let scan = HDRSideDataScan()
      _ = try await ProcessRunner.run(paths.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_frames",
        "-show_entries", "frame=:frame_side_data=side_data_type", "-of", "compact=p=0:nk=1", url.path],
        onLine: { scan.inspect($0) })
      if scan.hasHDR { throw TTError("EXPORT_HDR_MISMATCH", "SDR 输出仍包含 HDR 元数据") }
    }
    let tolerance = Segments.durationTolerance(segments: segments, video: source)
    guard info.width == source.width, info.height == source.height,
      info.bitDepth == source.bitDepth,
      info.chroma == source.chroma, info.videoCodec == source.outputCodec, info.hdr == source.hdr,
      abs(info.duration - duration) <= tolerance
    else { throw TTError("EXPORT_VALIDATION_FAILED", "导出尺寸、位深、编码或时长不符合源视频约束") }
    func displaySAR(_ video: VideoInfo) -> Double {
      let sar = VideoInfo.ratio(video.sar)
      return video.rotation % 180 == 0 ? sar : (sar > 0 ? 1 / sar : 0)
    }
    if displaySAR(source) > 0, abs(displaySAR(source) - displaySAR(info)) > 0.0001 {
      throw TTError("EXPORT_SAR_MISMATCH")
    }
    for (expected, actual) in [
      (source.colorPrimaries, info.colorPrimaries), (source.colorTransfer, info.colorTransfer),
      (source.colorSpace, info.colorSpace), (source.colorRange, info.colorRange),
      (source.masteringDisplay, info.masteringDisplay), (source.maxCLL, info.maxCLL),
    ] {
      if let expected, expected != actual {
        throw TTError("EXPORT_COLOR_METADATA_LOST", "\(expected) → \(actual ?? "missing")")
      }
    }
    guard source.hasAudio == info.hasAudio,
      !source.hasAudio
        || (source.audioChannels == info.audioChannels
          && source.audioSampleRate == info.audioSampleRate)
    else { throw TTError("EXPORT_AUDIO_MISMATCH") }
    if source.hasAudio {
      guard let audioDuration = info.audioDuration, let videoDuration = info.videoDuration,
        abs((info.audioStart + audioDuration) - (info.videoStart + videoDuration))
          <= min(0.1, tolerance),
        abs(info.audioStart - info.videoStart) <= min(0.1, tolerance)
      else { throw TTError("EXPORT_AV_SYNC_FAILED") }
    }
    return info
  }
  @discardableResult
  public func merged(
    video: VideoInfo, ranges: [CutRange], destination: URL, strategy: ExportStrategy,
    hardwareEncode: Bool = false,
    scoreboards: [ScoreboardOverlay]? = nil,
    progress: @escaping @Sendable (Double) -> Void = { _ in }
  ) async throws -> VideoInfo {
    try video.validate()
    let colorPlan = try ExportColorPlan(source: video)
    guard scoreboards == nil || (scoreboards!.count == ranges.count && scoreboards!.allSatisfy(\.isValid)) else {
      throw TTError("INVALID_SCOREBOARD")
    }
    let duration = ranges.reduce(0) { $0 + $1.duration }
    let probe = MediaProbe(paths: paths)
    // Copy is an optimization with validation, not a replacement for either clipping strategy.
    if colorPlan.toneMapTransfer == nil, scoreboards == nil && strategy == .fastSegmented, ranges.count == 1 {
      let boundaries = try await probe.withBoundaries(video, ranges: ranges)
      if Segments.canCopy(ranges, video: boundaries), video.videoCodec == video.outputCodec {
        do {
          try await run(
            [
              "-ss", Self.decimal(ranges[0].start), "-i", video.path, "-t", Self.decimal(duration),
              "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-avoid_negative_ts", "make_zero",
              "-movflags", "+faststart+write_colr", destination.path,
            ], duration: duration, progress: progress)
          return try await validate(destination, source: video, duration: duration, segments: 1)
        } catch is CancellationError { throw CancellationError() } catch {
          try? FileManager.default.removeItem(at: destination)
        }
      }
    }
    // All segments of one copied stream must use the same reordering policy.
    let tryHardware = hardwareEncode && colorPlan.toneMapTransfer == nil && colorPlan.target.canAttemptHardwareEncode
    var disableBFrames = tryHardware && ranges.contains {
      $0.duration * video.fps + 1e-9 < Double(Self.minimumReorderedFrames)
    }
    func exportPass(videoToolbox: Bool) async throws -> VideoInfo {
      try await transcode(
        video: video, ranges: ranges, destination: destination, strategy: strategy,
        videoToolbox: videoToolbox, disableBFrames: disableBFrames, scoreboards: scoreboards,
        colorPlan: colorPlan, duration: duration, progress: progress)
    }
    if tryHardware {
      do {
        FileHandle.standardError.write(Data("TTcut encode: \(video.outputCodec)_videotoolbox\n".utf8))
        do {
          return try await exportPass(videoToolbox: true)
        } catch is ShortHEVCSegment {
          // Average FPS can overestimate the frame count in a sparse VFR interval.
          try Task.checkCancellation()
          FileHandle.standardError.write(Data("TTcut: short HEVC segment, restarting without B-frames\n".utf8))
          disableBFrames = true
          return try await exportPass(videoToolbox: true)
        }
      } catch let error as TTError where Self.canRetryInSoftware(error) {
        try Task.checkCancellation()
        // Restart all segments together. Mixing encoder parameter sets breaks stream copy concatenation.
        FileHandle.standardError.write(Data("TTcut hardware encode: \(error.message). retry in software\n".utf8))
        if FileManager.default.fileExists(atPath: destination.path) {
          try FileManager.default.removeItem(at: destination)
        }
      }
    }
    return try await exportPass(videoToolbox: false)
  }
  private static func canRetryInSoftware(_ error: TTError) -> Bool {
    switch error.code {
    case "PROCESS_FAILED":
      return error.message.localizedCaseInsensitiveContains("videotoolbox")
    case "EXPORT_VALIDATION_FAILED", "EXPORT_SAR_MISMATCH", "EXPORT_COLOR_METADATA_LOST", "EXPORT_AV_SYNC_FAILED":
      return true
    default:
      return false
    }
  }
  private func transcode(
    video: VideoInfo, ranges: [CutRange], destination: URL, strategy: ExportStrategy,
    videoToolbox: Bool, disableBFrames: Bool, scoreboards: [ScoreboardOverlay]?, colorPlan: ExportColorPlan,
    duration: Double, progress: @escaping @Sendable (Double) -> Void
  ) async throws -> VideoInfo {
    let checkReordering = videoToolbox && colorPlan.target.outputCodec == "hevc" && !disableBFrames
    if strategy == .compatible {
      try await encode(video: video, ranges: ranges, destination: destination, disableBFrames: disableBFrames, videoToolbox: videoToolbox,
        scoreboards: scoreboards, colorPlan: colorPlan, progress: progress)
    } else if ranges.count == 1 {
      try await encode(
        video: video, ranges: ranges, destination: destination, disableBFrames: disableBFrames,
        videoToolbox: videoToolbox, seekStart: ranges[0].start, scoreboards: scoreboards,
        colorPlan: colorPlan, progress: progress)
    } else {
      let work = destination.deletingLastPathComponent().appendingPathComponent(
        ".segments-" + UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: work) }
      let shortSegment = disableBFrames || (!videoToolbox && ranges.contains {
        $0.duration * video.fps < Double(Self.minimumReorderedFrames)
      })
      let tracker = SegmentProgressTracker(count: ranges.count)
      let maxConcurrent = min(2, ranges.count)
      try await withThrowingTaskGroup(of: Void.self) { group in
        var nextIndex = 0
        func addNext() {
          guard nextIndex < ranges.count else { return }
          let index = nextIndex
          nextIndex += 1
          let range = ranges[index]
          let segment = work.appendingPathComponent("\(index).mp4")
          let board = scoreboards.map { [$0[index]] }
          group.addTask {
            try Task.checkCancellation()
            try await self.encode(
              video: video, ranges: [range], destination: segment, disableBFrames: shortSegment,
              videoToolbox: videoToolbox, seekStart: range.start, scoreboards: board,
              colorPlan: colorPlan
            ) { part in
              progress(tracker.update(index: index, value: part))
            }
            _ = try await self.validate(
              segment, source: colorPlan.target, duration: range.duration, segments: 1,
              requireSDRMetadata: colorPlan.toneMapTransfer != nil, checkReordering: checkReordering)
            progress(tracker.update(index: index, value: 1))
          }
        }
        for _ in 0..<maxConcurrent { addNext() }
        while try await group.next() != nil {
          try Task.checkCancellation()
          addNext()
        }
      }
      let lines = ranges.indices.map { "file '\($0).mp4'" }
      let list = work.appendingPathComponent("segments.txt")
      try lines.joined(separator: "\n").write(to: list, atomically: true, encoding: .utf8)
      try await run(
        [
          "-f", "concat", "-safe", "1", "-i", list.path, "-map", "0:v:0", "-map", "0:a:0?", "-c",
          "copy", "-movflags", "+faststart+write_colr", destination.path,
        ], duration: duration
      ) { part in progress(tracker.concat(part)) }
    }
    return try await validate(destination, source: colorPlan.target, duration: duration, segments: ranges.count, requireSDRMetadata: colorPlan.toneMapTransfer != nil, checkReordering: checkReordering)
  }
  static func coverToneFilter(_ video: VideoInfo) -> String {
    video.hdr == .sdr
      ? ""
      : "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,\(HDRToneMap.hable(hlg: HDRToneMap.isHLG(video))),zscale=t=bt709:m=bt709:r=full,"
  }
  public func cover(video: VideoInfo, destination: URL) async throws {
    let tone = Self.coverToneFilter(video)
    _ = try await ProcessRunner.run(
      paths.ffmpeg,
      [
        "-v", "error", "-nostdin", "-y", "-ss", "0", "-i", video.path, "-frames:v", "1", "-vf",
        tone + "scale=640:-2", "-update", "1", destination.path,
      ])
  }
}
