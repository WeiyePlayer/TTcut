import Foundation

/// TableNet D2 (`frozen_D2_v1`): heatmap decoding, reliability, fast-mode view selection and
/// standard-mode calibration aggregation.
///
/// Swift port of `worker/ttcut_worker/tablenet_d2.py`; both read the replay fixtures under
/// `Tests/Core/Fixtures/tablenet-d2` and must keep the same constants and rules.
public enum TableNetD2 {
  public static let modelID = "tablenet_d2"
  public static let checkpointSHA256 = "0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df"
  public static let modelName = "TableNetD2"
  public static let sampleCount = 12
  public static let sampleEndMarginSeconds = 0.25
  public static let inputWidth = 512
  public static let inputHeight = 288
  public static let heatmapStride = 4
  public static let heatmapWidth = inputWidth / heatmapStride
  public static let heatmapHeight = inputHeight / heatmapStride
  public static let keypointCount = 9
  public static let cacheMaxSide = 768

  static let heatmapScoreThreshold = 0.15
  static let minFitPoints = 5
  static let maxFitResidual = 4.0
  static let minPresence = 0.5
  static let maxTruncation = 0.5
  static let minCornerScore = 0.20
  static let quadMarginRatio = 0.6

  public static let viewMethod = "tablenet_d2_video_v2"
  static let maxTableWidth16x9 = 0.528
  static let referenceCropWidth = 0.75
  static let sideMargin = 0.03
  static let edgeTableRatio = 0.14
  static let edgeFreeSpaceRatio = 0.25
  static let segmentTolerance = 0.06
  static let minReliableFrames = 6
  static let minCropVotes = 7
  static let cropEqualsFrameTolerance = 0.01

  public static let aggregationRule = "tablenet_d2_median_v1"
  static let consistencyToleranceRatio = 0.020
  static let minConsistentFrames = 6
  static let maxEdgeRatio = 1.35

  /// Table landmarks in metres: four corners, side midpoints and the centre.
  static let tablePoints: [Point] = [
    Point(0, 0), Point(1.525, 0), Point(1.525, 2.74), Point(0, 2.74),
    Point(0.7625, 0), Point(1.525, 1.37), Point(0.7625, 2.74), Point(0, 1.37),
    Point(0.7625, 1.37),
  ]

  /// Constants recorded in `view_selection.constants`; keys match `TABLENET_D2.view_constants`.
  public static let viewConstants: [String: Double] = [
    "sample_count": Double(sampleCount), "max_table_width_16x9": maxTableWidth16x9,
    "reference_crop_width": referenceCropWidth, "side_margin": sideMargin,
    "edge_table_ratio": edgeTableRatio, "edge_free_space_ratio": edgeFreeSpaceRatio,
    "segment_tolerance": segmentTolerance, "min_reliable_frames": Double(minReliableFrames),
    "min_crop_votes": Double(minCropVotes), "crop_equals_frame_tolerance": cropEqualsFrameTolerance,
    "min_presence": minPresence, "max_truncation": maxTruncation, "min_corner_score": minCornerScore,
    "quad_margin_ratio": quadMarginRatio,
  ]

  // MARK: - Predictions

  public struct Prediction: Codable, Sendable {
    public var presence: Double
    public var truncation: Double
    public var visibility: [Double]
    public var cornerScores: [Double]
    public var pointScores: [Double]?
    public var points: [Point]?
    public var corners: [Point]
    public var quadValid: Bool
    public var failureReason: String?

    enum CodingKeys: String, CodingKey {
      case presence, truncation, visibility, corners, points
      case cornerScores = "corner_scores", pointScores = "point_scores"
      case quadValid = "quad_valid", failureReason = "failure_reason"
    }

    public init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      presence = try c.decode(Double.self, forKey: .presence)
      truncation = try c.decode(Double.self, forKey: .truncation)
      visibility = try c.decodeIfPresent([Double].self, forKey: .visibility) ?? []
      cornerScores = try c.decode([Double].self, forKey: .cornerScores)
      pointScores = try c.decodeIfPresent([Double].self, forKey: .pointScores)
      points = try c.decodeIfPresent([[Double]].self, forKey: .points)?.map { Point($0[0], $0[1]) }
      corners = try c.decode([[Double]].self, forKey: .corners).map { Point($0[0], $0[1]) }
      quadValid = try c.decode(Bool.self, forKey: .quadValid)
      failureReason = try c.decodeIfPresent(String.self, forKey: .failureReason)
    }

    public func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(presence, forKey: .presence)
      try c.encode(truncation, forKey: .truncation)
      try c.encode(visibility, forKey: .visibility)
      try c.encode(cornerScores, forKey: .cornerScores)
      try c.encodeIfPresent(pointScores, forKey: .pointScores)
      try c.encodeIfPresent(points?.map { [$0.x, $0.y] }, forKey: .points)
      try c.encode(corners.map { [$0.x, $0.y] }, forKey: .corners)
      try c.encode(quadValid, forKey: .quadValid)
      try c.encodeIfPresent(failureReason, forKey: .failureReason)
    }

    public init(
      presence: Double, truncation: Double, visibility: [Double], cornerScores: [Double],
      pointScores: [Double]? = nil, points: [Point]? = nil, corners: [Point], quadValid: Bool,
      failureReason: String? = nil
    ) {
      self.presence = presence
      self.truncation = truncation
      self.visibility = visibility
      self.cornerScores = cornerScores
      self.pointScores = pointScores
      self.points = points
      self.corners = corners
      self.quadValid = quadValid
      self.failureReason = failureReason
    }
  }

  /// First failed reliability condition, or nil when the frame is reliable.
  public static func frameFailure(_ prediction: Prediction) -> String? {
    if let reason = prediction.failureReason,
      ["missing_frame", "duplicate_pts", "inference_error"].contains(reason)
    {
      return reason
    }
    if prediction.presence < minPresence { return "table_absent" }
    if prediction.truncation >= maxTruncation { return "table_truncated" }
    if !prediction.quadValid { return "invalid_quad" }
    if prediction.cornerScores.prefix(4).min() ?? 0 < minCornerScore { return "low_corner_score" }
    return nil
  }

  public static func isReliable(_ prediction: Prediction?) -> Bool {
    guard let prediction, prediction.corners.count == 4 else { return false }
    return frameFailure(prediction) == nil
  }

  // MARK: - Linear algebra

  /// Eigen-decomposition of a symmetric matrix by cyclic Jacobi rotations (ascending eigenvalues).
  static func symmetricEigen(_ input: [[Double]]) -> (values: [Double], vectors: [[Double]]) {
    let n = input.count
    var a = input
    var v = (0..<n).map { i in (0..<n).map { $0 == i ? 1.0 : 0.0 } }
    for _ in 0..<100 {
      var off = 0.0
      for i in 0..<n { for j in (i + 1)..<n { off += a[i][j] * a[i][j] } }
      if off < 1e-30 { break }
      for p in 0..<n {
        for q in (p + 1)..<n where abs(a[p][q]) > 1e-300 {
          let theta = (a[q][q] - a[p][p]) / (2 * a[p][q])
          let t = (theta >= 0 ? 1.0 : -1.0) / (abs(theta) + (theta * theta + 1).squareRoot())
          let c = 1 / (t * t + 1).squareRoot()
          let s = t * c
          for k in 0..<n {
            let akp = a[k][p]
            let akq = a[k][q]
            a[k][p] = c * akp - s * akq
            a[k][q] = s * akp + c * akq
          }
          for k in 0..<n {
            let apk = a[p][k]
            let aqk = a[q][k]
            a[p][k] = c * apk - s * aqk
            a[q][k] = s * apk + c * aqk
          }
          for k in 0..<n {
            let vkp = v[k][p]
            let vkq = v[k][q]
            v[k][p] = c * vkp - s * vkq
            v[k][q] = s * vkp + c * vkq
          }
        }
      }
    }
    let order = (0..<n).sorted { a[$0][$0] < a[$1][$1] }
    return (order.map { a[$0][$0] }, order.map { column in (0..<n).map { v[$0][column] } })
  }

  static func multiply(_ a: [[Double]], _ b: [[Double]]) -> [[Double]] {
    (0..<a.count).map { i in
      (0..<b[0].count).map { j in (0..<b.count).reduce(0) { $0 + a[i][$1] * b[$1][j] } }
    }
  }

  static func inverse3(_ m: [[Double]]) -> [[Double]]? {
    let det = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
      - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
      + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    guard abs(det) > 1e-300, det.isFinite else { return nil }
    let c: [[Double]] = [
      [m[1][1] * m[2][2] - m[1][2] * m[2][1], m[0][2] * m[2][1] - m[0][1] * m[2][2], m[0][1] * m[1][2] - m[0][2] * m[1][1]],
      [m[1][2] * m[2][0] - m[1][0] * m[2][2], m[0][0] * m[2][2] - m[0][2] * m[2][0], m[0][2] * m[1][0] - m[0][0] * m[1][2]],
      [m[1][0] * m[2][1] - m[1][1] * m[2][0], m[0][1] * m[2][0] - m[0][0] * m[2][1], m[0][0] * m[1][1] - m[0][1] * m[1][0]],
    ]
    return c.map { $0.map { $0 / det } }
  }

  static func hartley(_ points: [Point]) -> (normalized: [Point], transform: [[Double]]) {
    let mx = points.map(\.x).reduce(0, +) / Double(points.count)
    let my = points.map(\.y).reduce(0, +) / Double(points.count)
    let rms = (points.map { ($0.x - mx) * ($0.x - mx) + ($0.y - my) * ($0.y - my) }.reduce(0, +)
      / Double(points.count)).squareRoot()
    let scale = rms > 1e-12 ? 2.0.squareRoot() / rms : 1.0
    return (
      points.map { Point(($0.x - mx) * scale, ($0.y - my) * scale) },
      [[scale, 0, -scale * mx], [0, scale, -scale * my], [0, 0, 1]]
    )
  }

  /// Normalized DLT homography `H` with `target ~ H * source` (row-major 3x3).
  static func homography(from source: [Point], to target: [Point]) -> [[Double]]? {
    guard source.count == target.count, source.count >= 4 else { return nil }
    let (src, tSrc) = hartley(source)
    let (dst, tDst) = hartley(target)
    var ata = [[Double]](repeating: [Double](repeating: 0, count: 9), count: 9)
    for (p, q) in zip(src, dst) {
      let rows: [[Double]] = [
        [-p.x, -p.y, -1, 0, 0, 0, q.x * p.x, q.x * p.y, q.x],
        [0, 0, 0, -p.x, -p.y, -1, q.y * p.x, q.y * p.y, q.y],
      ]
      for row in rows { for i in 0..<9 { for j in 0..<9 { ata[i][j] += row[i] * row[j] } } }
    }
    let h = symmetricEigen(ata).vectors[0]
    let normalized = [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], h[8]]]
    guard let inverse = inverse3(tDst) else { return nil }
    var result = multiply(multiply(inverse, normalized), tSrc)
    if abs(result[2][2]) > 1e-12 {
      let scale = result[2][2]
      result = result.map { $0.map { $0 / scale } }
    }
    return result.allSatisfy({ $0.allSatisfy(\.isFinite) }) ? result : nil
  }

  static func project(_ h: [[Double]], _ points: [Point]) -> [Point]? {
    var output: [Point] = []
    for p in points {
      let w = h[2][0] * p.x + h[2][1] * p.y + h[2][2]
      guard abs(w) >= 1e-12 else { return nil }
      output.append(Point(
        (h[0][0] * p.x + h[0][1] * p.y + h[0][2]) / w, (h[1][0] * p.x + h[1][1] * p.y + h[1][2]) / w))
    }
    return output
  }

  /// 2-norm condition number of a 3x3 matrix.
  static func condition(_ h: [[Double]]) -> Double {
    let hth = (0..<3).map { i in (0..<3).map { j in (0..<3).reduce(0) { $0 + h[$1][i] * h[$1][j] } } }
    let values = symmetricEigen(hth).values
    guard let low = values.first, let high = values.last, low > 0 else { return .infinity }
    return (high / low).squareRoot()
  }

  static func signedArea(_ points: [Point]) -> Double {
    var total = 0.0
    for i in points.indices {
      let next = points[(i + 1) % points.count]
      total += points[i].x * next.y - next.x * points[i].y
    }
    return 0.5 * total
  }

  /// `geometry.validate_quad` with its default area limits and no visibility hints.
  static func validateQuad(_ points: [Point], width: Double, height: Double, margin: Double) -> Bool {
    guard points.count == 4, points.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { return false }
    var crosses: [Double] = []
    var edges: [Double] = []
    for i in 0..<4 {
      let a = points[i]
      let b = points[(i + 1) % 4]
      let c = points[(i + 2) % 4]
      let v1 = Point(b.x - a.x, b.y - a.y)
      let v2 = Point(c.x - b.x, c.y - b.y)
      edges.append(hypot(v1.x, v1.y))
      crosses.append(v1.x * v2.y - v1.y * v2.x)
    }
    guard edges.min()! >= 8 else { return false }
    let signs = crosses.filter { abs($0) > 1e-6 }.map { $0 > 0 }
    guard signs.count >= 4, signs.allSatisfy({ $0 }) || signs.allSatisfy({ !$0 }) else { return false }
    let areaRatio = abs(signedArea(points)) / max(1, width * height)
    guard areaRatio >= 0.005, areaRatio <= 0.95 else { return false }
    let mx = width * margin
    let my = height * margin
    guard points.allSatisfy({ $0.x >= -mx && $0.x <= width + mx && $0.y >= -my && $0.y <= height + my })
    else { return false }
    guard let h = homography(from: Array(tablePoints.prefix(4)), to: points) else { return false }
    let value = condition(h)
    return value.isFinite && value <= 1e8
  }

  /// Clockwise by centroid polar angle, starting at top-left so edge 0-1 is the upper edge.
  public static func screenOrder(_ corners: [Point]) -> [Point] {
    let cx = corners.map(\.x).reduce(0, +) / Double(corners.count)
    let cy = corners.map(\.y).reduce(0, +) / Double(corners.count)
    let angles = corners.map { atan2($0.y - cy, $0.x - cx) }
    // Stable sort, like NumPy's `argsort(kind="stable")`.
    var ordered = corners.indices.sorted { angles[$0] < angles[$1] || (angles[$0] == angles[$1] && $0 < $1) }
      .map { corners[$0] }
    if signedArea(ordered) < 0 { ordered.reverse() }
    var bestKey: (Int, Double, Double, Int)?
    var bestRot = ordered
    for shift in 0..<4 {
      let rot = Array(ordered[shift...] + ordered[..<shift])
      let topY = (rot[0].y + rot[1].y) * 0.5
      let bottomY = (rot[2].y + rot[3].y) * 0.5
      let leftX = (rot[0].x + rot[3].x) * 0.5
      let rightX = (rot[1].x + rot[2].x) * 0.5
      let key = ((topY < bottomY && leftX < rightX) ? 0 : 1, topY, rot[0].x + rot[0].y, shift)
      if let current = bestKey {
        if key < current {
          bestKey = key
          bestRot = rot
        }
      } else {
        bestKey = key
        bestRot = rot
      }
    }
    return bestRot
  }

  // MARK: - Preprocessing geometry

  /// Twelve centre samples `(i + 0.5) / 12 * D`, capped at `D - 0.25` and floored at 0.
  public static func sampleTimes(duration: Double) -> [Double] {
    let upper = duration - sampleEndMarginSeconds
    return (0..<sampleCount).map { max(0, min((Double($0) + 0.5) / Double(sampleCount) * duration, upper)) }
  }

  /// Pillow `Image.thumbnail((768, 768))` target size.
  public static func thumbnailSize(width: Int, height: Int, limit: Int = cacheMaxSide) -> (Int, Int) {
    if width <= limit && height <= limit { return (width, height) }
    let aspect = Double(width) / Double(height)
    let l = Double(limit)
    if 1 >= aspect {
      let candidates = [floor(l * aspect), ceil(l * aspect)]
      let x = candidates.min { abs(aspect - $0 / l) < abs(aspect - $1 / l) }!
      return (max(Int(x), 1), limit)
    }
    let candidates = [floor(l / aspect), ceil(l / aspect)]
    func cost(_ n: Double) -> Double { n == 0 ? 0 : abs(aspect - l / n) }
    let y = candidates.min { cost($0) < cost($1) }!
    return (limit, max(Int(y), 1))
  }

  /// Original display pixels to the 512x288 input: `input = scale * thumbScale * original + offset`.
  public struct Letterbox: Sendable, Equatable {
    public var thumbWidth: Int
    public var thumbHeight: Int
    public var thumbScale: Double
    public var scale: Double
    public var offsetX: Double
    public var offsetY: Double

    public init(width: Int, height: Int) {
      let (tw, th) = TableNetD2.thumbnailSize(width: width, height: height)
      thumbWidth = tw
      thumbHeight = th
      thumbScale = Double(tw) / Double(width)
      scale = min(Double(TableNetD2.inputWidth) / Double(tw), Double(TableNetD2.inputHeight) / Double(th))
      offsetX = (Double(TableNetD2.inputWidth) - scale * Double(tw)) / 2
      offsetY = (Double(TableNetD2.inputHeight) - scale * Double(th)) / 2
    }

    public func toOriginal(_ points: [Point]) -> [Point] {
      points.map { Point(($0.x - offsetX) / scale / thumbScale, ($0.y - offsetY) / scale / thumbScale) }
    }
  }

  // MARK: - Decoding

  /// Peak + quadratic sub-pixel offset (clamped to +-0.5); input-space points and raw scores.
  /// `heatmaps` holds nine row-major `height x width` planes.
  public static func decodeHeatmaps(_ heatmaps: [Float], width: Int, height: Int) -> (points: [Point], scores: [Double]) {
    var points: [Point] = []
    var scores: [Double] = []
    let plane = width * height
    for channel in 0..<(heatmaps.count / plane) {
      let base = channel * plane
      var best = base
      for index in base..<(base + plane) where heatmaps[index] > heatmaps[best] { best = index }
      let x = (best - base) % width
      let y = (best - base) / width
      func at(_ x: Int, _ y: Int) -> Double { Double(heatmaps[base + y * width + x]) }
      scores.append(at(x, y))
      var fx = Double(x)
      var fy = Double(y)
      if x > 0 && x < width - 1 {
        let den = at(x - 1, y) - 2 * at(x, y) + at(x + 1, y)
        if den < -1e-9 { fx += min(0.5, max(-0.5, 0.5 * (at(x - 1, y) - at(x + 1, y)) / den)) }
      }
      if y > 0 && y < height - 1 {
        let den = at(x, y - 1) - 2 * at(x, y) + at(x, y + 1)
        if den < -1e-9 { fy += min(0.5, max(-0.5, 0.5 * (at(x, y - 1) - at(x, y + 1)) / den)) }
      }
      points.append(Point(fx * Double(heatmapStride), fy * Double(heatmapStride)))
    }
    return (points, scores)
  }

  /// One homography over keypoints scoring above 0.15, trimming the worst until residual <= 4.
  public static func solveCorners(_ points: [Point], _ scores: [Double]) -> [Point] {
    let raw = Array(points.prefix(4))
    var indices = scores.indices.filter { scores[$0] > heatmapScoreThreshold }
    guard indices.count >= minFitPoints else { return raw }
    var h: [[Double]]
    while true {
      guard let fit = homography(from: indices.map { tablePoints[$0] }, to: indices.map { points[$0] }),
        let projected = project(fit, indices.map { tablePoints[$0] })
      else { return raw }
      h = fit
      let errors = zip(projected, indices).map { $0.distance(to: points[$1]) }
      let worst = errors.indices.max { errors[$0] < errors[$1] || (errors[$0] == errors[$1] && $0 > $1) }!
      if indices.count <= minFitPoints || errors[worst] <= maxFitResidual { break }
      indices.remove(at: worst)
    }
    guard let corners = project(h, Array(tablePoints.prefix(4))) else { return raw }
    return validateQuad(
      corners, width: Double(inputWidth), height: Double(inputHeight), margin: quadMarginRatio) ? corners : raw
  }

  static func sigmoid(_ value: Double) -> Double { 1 / (1 + exp(-value)) }

  /// Decode one frame's raw outputs into display-space predictions plus its reliability.
  public static func predictFrame(
    heatmaps: [Float], visibility: [Float], presence: Float, truncation: Float, box: Letterbox,
    width: Int, height: Int
  ) -> Prediction {
    let (points, scores) = decodeHeatmaps(heatmaps, width: heatmapWidth, height: heatmapHeight)
    let fitted = box.toOriginal(solveCorners(points, scores))
    var prediction = Prediction(
      presence: sigmoid(Double(presence)), truncation: sigmoid(Double(truncation)),
      visibility: visibility.prefix(4).map { sigmoid(Double($0)) },
      cornerScores: Array(scores.prefix(4)), pointScores: scores, points: box.toOriginal(points),
      corners: fitted,
      quadValid: validateQuad(fitted, width: Double(width), height: Double(height), margin: quadMarginRatio))
    prediction.failureReason = frameFailure(prediction)
    return prediction
  }

  // MARK: - Fast-mode view selection

  public static func cropBox(width: Int, height: Int) -> (width: Int, height: Int, left: Int, top: Int)? {
    let unit = min(width / 4, height / 3)
    guard width > 0, height > 0, unit > 0 else { return nil }
    return (4 * unit, 3 * unit, (width - 4 * unit) / 2, (height - 3 * unit) / 2)
  }

  /// The centre 4:3 window as fractions `(x0, x1, y0, y1)`.
  public static func cropWindow(width: Int, height: Int) -> (x0: Double, x1: Double, y0: Double, y1: Double) {
    guard let box = cropBox(width: width, height: height) else { return (0, 1, 0, 1) }
    let w = Double(width)
    let h = Double(height)
    return (Double(box.left) / w, Double(box.left + box.width) / w, Double(box.top) / h, Double(box.top + box.height) / h)
  }

  public static func cropEqualsFrame(width: Int, height: Int) -> Bool {
    abs((Double(width) / Double(height)) / (4.0 / 3.0) - 1) <= cropEqualsFrameTolerance
  }

  /// `0.528 / 0.75 * c`; exactly 0.528 for native 16:9.
  public static func widthThreshold(cropWidth: Double) -> Double {
    maxTableWidth16x9 * (cropWidth / referenceCropWidth)
  }

  static func median(_ values: [Double]) -> Double {
    let sorted = values.sorted()
    let middle = sorted.count / 2
    return sorted.count.isMultiple(of: 2) ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
  }

  typealias Extent = (left: Double, right: Double, top: Double, bottom: Double)

  static func extent(_ corners: [Point], width: Int, height: Int) -> Extent {
    let w = Double(width)
    let h = Double(height)
    return (corners.map(\.x).min()! / w, corners.map(\.x).max()! / w, corners.map(\.y).min()! / h, corners.map(\.y).max()! / h)
  }

  /// Group reliable frames (time order) by left/right table extent; drop isolated frames.
  static func cameraSegments(_ extents: [Extent]) -> [[Int]] {
    var segments: [[Int]] = []
    var current: [Int] = []
    var pending: Int?
    for index in extents.indices {
      let value = extents[index]
      func nearCurrent() -> Bool {
        let left = median(current.map { extents[$0].left })
        let right = median(current.map { extents[$0].right })
        return max(abs(value.left - left), abs(value.right - right)) <= segmentTolerance
      }
      if current.isEmpty || nearCurrent() {
        current.append(index)
        pending = nil
      } else if let previous = pending,
        max(abs(value.left - extents[previous].left), abs(value.right - extents[previous].right)) <= segmentTolerance
      {
        if current.count >= 2 { segments.append(current) }
        current = [previous, index]
        pending = nil
      } else {
        pending = index
      }
    }
    if current.count >= 2 { segments.append(current) }
    return segments
  }

  public struct ViewSample: Codable, Sendable, Equatable {
    public var index: Int
    public var requestedTimeSeconds: Double?
    public var actualTimeSeconds: Double?
    public var reliable: Bool
    public var failureReason: String?
    public var left: Double?
    public var right: Double?
    public var top: Double?
    public var bottom: Double?
    enum CodingKeys: String, CodingKey {
      case index, reliable, left, right, top, bottom
      case requestedTimeSeconds = "requested_time_seconds", actualTimeSeconds = "actual_time_seconds"
      case failureReason = "failure_reason"
    }
    public init(
      index: Int, requestedTimeSeconds: Double? = nil, actualTimeSeconds: Double? = nil, reliable: Bool,
      failureReason: String?, left: Double? = nil, right: Double? = nil, top: Double? = nil, bottom: Double? = nil
    ) {
      self.index = index
      self.requestedTimeSeconds = requestedTimeSeconds
      self.actualTimeSeconds = actualTimeSeconds
      self.reliable = reliable
      self.failureReason = failureReason
      self.left = left
      self.right = right
      self.top = top
      self.bottom = bottom
    }
    public func encode(to encoder: Encoder) throws {
      // Nulls are written explicitly; the contract requires every key.
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(index, forKey: .index)
      try c.encode(requestedTimeSeconds, forKey: .requestedTimeSeconds)
      try c.encode(actualTimeSeconds, forKey: .actualTimeSeconds)
      try c.encode(reliable, forKey: .reliable)
      try c.encode(failureReason, forKey: .failureReason)
      try c.encode(left, forKey: .left)
      try c.encode(right, forKey: .right)
      try c.encode(top, forKey: .top)
      try c.encode(bottom, forKey: .bottom)
    }
  }

  public struct ViewSegment: Codable, Sendable, Equatable {
    public var frameCount: Int
    public var left, right, top, bottom, width: Double
    public var safe: Bool
    public var cropVote: Bool
    enum CodingKeys: String, CodingKey {
      case left, right, top, bottom, width, safe
      case frameCount = "frame_count", cropVote = "crop_vote"
    }
  }

  public struct CropWindow: Codable, Sendable, Equatable { public var x0, x1, y0, y1: Double }
  public struct ViewModel: Codable, Sendable, Equatable {
    public var id = TableNetD2.modelID
    public var checkpointSHA256 = TableNetD2.checkpointSHA256
    public var modelFilename: String?
    public var modelSHA256: String?
    enum CodingKeys: String, CodingKey {
      case id, checkpointSHA256 = "checkpoint_sha256", modelFilename = "model_filename", modelSHA256 = "model_sha256"
    }
    public init(modelFilename: String? = nil, modelSHA256: String? = nil) {
      self.modelFilename = modelFilename
      self.modelSHA256 = modelSHA256
    }
    public func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(id, forKey: .id)
      try c.encode(checkpointSHA256, forKey: .checkpointSHA256)
      try c.encode(modelFilename, forKey: .modelFilename)
      try c.encode(modelSHA256, forKey: .modelSHA256)
    }
  }
  public struct ViewTiming: Codable, Sendable, Equatable {
    public var modelLoadSeconds = 0.0
    public var samplingSeconds = 0.0
    public var inferenceSeconds = 0.0
    enum CodingKeys: String, CodingKey {
      case modelLoadSeconds = "model_load_seconds", samplingSeconds = "sampling_seconds", inferenceSeconds = "inference_seconds"
    }
    public init(modelLoadSeconds: Double = 0, samplingSeconds: Double = 0, inferenceSeconds: Double = 0) {
      self.modelLoadSeconds = modelLoadSeconds
      self.samplingSeconds = samplingSeconds
      self.inferenceSeconds = inferenceSeconds
    }
  }

  /// `view_selection` in the shape of the shared v6 contract.
  public struct ViewSelection: Codable, Sendable, Equatable {
    public var method = TableNetD2.viewMethod
    public var model = ViewModel()
    public var constants = TableNetD2.viewConstants
    public var cropWindow: CropWindow
    public var widthThreshold: Double
    public var samples: [ViewSample] = []
    public var segments: [ViewSegment] = []
    public var reliableCount = 0
    public var cameraChanges = 0
    public var cropVotes = 0
    public var view: String
    public var reason: String
    public var timing = ViewTiming()
    public var error: String?
    enum CodingKeys: String, CodingKey {
      case method, model, constants, samples, segments, view, reason, timing, error
      case cropWindow = "crop_window", widthThreshold = "width_threshold", reliableCount = "reliable_count"
      case cameraChanges = "camera_changes", cropVotes = "crop_votes"
    }
  }

  public static func emptySelection(width: Int, height: Int, view: String, reason: String) -> ViewSelection {
    let window = cropWindow(width: width, height: height)
    return ViewSelection(
      cropWindow: CropWindow(x0: window.x0, x1: window.x1, y0: window.y0, y1: window.y1),
      widthThreshold: widthThreshold(cropWidth: window.x1 - window.x0), view: view, reason: reason)
  }

  public static func cropEqualsFrameSelection(width: Int, height: Int) -> ViewSelection {
    emptySelection(width: width, height: height, view: "center_4x3", reason: "crop_equals_frame")
  }

  /// Decide the whole video's rally-model input from twelve D2 predictions.
  public static func selectView(_ predictions: [Prediction?], width: Int, height: Int) -> ViewSelection {
    var result = emptySelection(width: width, height: height, view: "full_frame", reason: "too_few_reliable_frames")
    let window = result.cropWindow
    let verticalCrop = window.y0 > 0 || window.y1 < 1
    var extents: [Extent] = []
    for (index, prediction) in predictions.enumerated() {
      let reliable = isReliable(prediction)
      let value = reliable ? extent(prediction!.corners, width: width, height: height) : nil
      if let value { extents.append(value) }
      result.samples.append(ViewSample(
        index: index, reliable: reliable,
        failureReason: reliable ? nil : prediction.map(frameFailure) ?? "missing_frame",
        left: value?.left, right: value?.right, top: value?.top, bottom: value?.bottom))
    }
    result.reliableCount = extents.count
    guard extents.count >= minReliableFrames else { return result }
    let groups = cameraSegments(extents)
    let covered = groups.reduce(0) { $0 + $1.count }
    var votes = 0
    var edgeVotes = 0
    let cropWidth = window.x1 - window.x0
    var fullSegments: [(count: Int, reason: String)] = []
    for group in groups {
      let left = median(group.map { extents[$0].left })
      let right = median(group.map { extents[$0].right })
      let top = median(group.map { extents[$0].top })
      let bottom = median(group.map { extents[$0].bottom })
      let tableWidth = right - left
      var safe = left >= window.x0 + sideMargin && right <= window.x1 - sideMargin
      if verticalCrop { safe = safe && top >= window.y0 + sideMargin && bottom <= window.y1 - sideMargin }
      let narrow = tableWidth <= result.widthThreshold
      let vote = safe && narrow
      if vote {
        votes += group.count
        // Keep the original crop tally. Only a majority of offset frames can veto it.
        if width * 3 > height * 4 {
          let clearance = min(left - window.x0, window.x1 - right)
          let limit = min(tableWidth * edgeTableRatio, (cropWidth - tableWidth) * edgeFreeSpaceRatio)
          if clearance + 1e-12 < limit { edgeVotes += group.count }
        }
      } else {
        fullSegments.append((group.count, narrow ? "table_near_crop_edge" : "table_too_wide"))
      }
      result.segments.append(ViewSegment(
        frameCount: group.count, left: left, right: right, top: top, bottom: bottom, width: tableWidth,
        safe: safe, cropVote: vote))
    }
    result.cameraChanges = max(0, groups.count - 1)
    result.cropVotes = votes
    if 2 * covered < extents.count {
      result.reason = "table_position_inconsistent"
      return result
    }
    if edgeVotes >= minCropVotes {
      result.reason = "table_off_center"
      return result
    }
    if votes >= minCropVotes {
      result.view = "center_4x3"
      result.reason = "table_inside_crop"
      return result
    }
    // Largest full-frame segment explains the decision; the earliest wins a tie.
    if let largest = fullSegments.indices.max(by: {
      fullSegments[$0].count < fullSegments[$1].count || (fullSegments[$0].count == fullSegments[$1].count && $0 > $1)
    }) {
      result.reason = fullSegments[largest].reason
    } else {
      result.reason = "insufficient_crop_votes"
    }
    return result
  }

  // MARK: - Standard-mode calibration

  public struct CalibrationDetails: Sendable, Equatable {
    public var reliableCount = 0
    public var consistentCount = 0
    public var consistentFrames: [Int] = []
    public var tolerancePixels = 0.0
    public var rejectionReason: String?
  }

  public struct CalibrationOutcome: Sendable {
    public var corners: [Point]
    public var details: CalibrationDetails
  }

  public struct CalibrationRejection: Error, Sendable {
    public var details: CalibrationDetails
    public var error: TTError
  }

  /// Median of mutually consistent reliable frames, in screen order.
  public static func aggregateCalibration(
    _ predictions: [Prediction?], width: Int, height: Int
  ) -> Result<CalibrationOutcome, CalibrationRejection> {
    let diagonal = hypot(Double(width), Double(height))
    let reliable: [(index: Int, corners: [Point])] = predictions.enumerated().compactMap { index, prediction in
      isReliable(prediction) ? (index, screenOrder(prediction!.corners)) : nil
    }
    var details = CalibrationDetails(
      reliableCount: reliable.count, tolerancePixels: consistencyToleranceRatio * diagonal)
    func reject(_ reason: String, _ message: String) -> Result<CalibrationOutcome, CalibrationRejection> {
      details.rejectionReason = reason
      return .failure(CalibrationRejection(details: details, error: TTError(
        "AUTO_CALIBRATION_FAILED",
        "\(message) (\(reason); reliable frames \(details.reliableCount)/\(predictions.count), consistent frames \(details.consistentCount), minimum \(minConsistentFrames))."
      )))
    }
    guard reliable.count >= minConsistentFrames else {
      return reject("too_few_reliable_frames", "Automatic calibration found too few reliable table frames")
    }
    func medianCorners(_ frames: [[Point]]) -> [Point] {
      (0..<4).map { corner in
        Point(median(frames.map { $0[corner].x }), median(frames.map { $0[corner].y }))
      }
    }
    func distance(_ frame: [Point], _ center: [Point]) -> Double {
      zip(frame, center).map { $0.distance(to: $1) }.max()!
    }
    let stacked = reliable.map(\.corners)
    let center = medianCorners(stacked)
    let consistent = stacked.map { distance($0, center) <= details.tolerancePixels }
    details.consistentCount = consistent.filter { $0 }.count
    details.consistentFrames = zip(reliable, consistent).filter(\.1).map(\.0.index)
    guard details.consistentCount >= minConsistentFrames else {
      return reject("too_few_consistent_frames", "Automatic calibration found no stable table position")
    }
    let rest = zip(stacked, consistent).filter { !$0.1 }.map(\.0)
    if rest.count >= minConsistentFrames {
      let restCenter = medianCorners(rest)
      if rest.filter({ distance($0, restCenter) <= details.tolerancePixels }).count >= minConsistentFrames {
        return reject("conflicting_camera_positions", "The video shows two stable camera positions")
      }
    }
    let corners = medianCorners(zip(stacked, consistent).filter(\.1).map(\.0))
    do {
      try Calibration(width: width, height: height, points: corners).validate()
    } catch {
      return reject(
        "geometry_check_failed",
        "Automatic calibration corners failed the geometry check: \((error as? TTError)?.code ?? "\(error)")")
    }
    if corners[1].distance(to: corners[0]) > maxEdgeRatio * corners[2].distance(to: corners[3]) {
      return reject("edge_ratio", "Automatic calibration corners failed the edge ratio check")
    }
    let table = [Point(0, 0), Point(274, 0), Point(274, 152.5), Point(0, 152.5)]
    guard (try? Homography(from: table, to: corners)) != nil, (try? Homography(from: corners, to: table)) != nil else {
      return reject("invalid_matrix", "Automatic calibration corners do not form a valid homography")
    }
    return .success(CalibrationOutcome(corners: corners, details: details))
  }

  // MARK: - Records

  /// One `table_analysis` sample in the shared snake_case shape (`tableNetD2SampleSchema`).
  public struct SampleRecord: Codable, Sendable, Equatable {
    public var index: Int
    public var requestedTimeSeconds: Double
    public var actualTimeSeconds: Double?
    public var reliable: Bool
    public var failureReason: String?
    public var presence: Double?
    public var truncation: Double?
    public var visibility: [Double]?
    public var cornerScores: [Double]?
    public var pointScores: [Double]?
    public var points: [[Double]]?
    public var corners: [[Double]]?
    public var forwardSeconds: Double?
    public var consistent: Bool
    enum CodingKeys: String, CodingKey {
      case index, reliable, presence, truncation, visibility, points, corners, consistent
      case requestedTimeSeconds = "requested_time_seconds", actualTimeSeconds = "actual_time_seconds"
      case failureReason = "failure_reason", cornerScores = "corner_scores", pointScores = "point_scores"
      case forwardSeconds = "forward_seconds"
    }
    public func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(index, forKey: .index)
      try c.encode(requestedTimeSeconds, forKey: .requestedTimeSeconds)
      try c.encode(actualTimeSeconds, forKey: .actualTimeSeconds)
      try c.encode(reliable, forKey: .reliable)
      try c.encode(failureReason, forKey: .failureReason)
      try c.encodeIfPresent(presence, forKey: .presence)
      try c.encodeIfPresent(truncation, forKey: .truncation)
      try c.encodeIfPresent(visibility, forKey: .visibility)
      try c.encodeIfPresent(cornerScores, forKey: .cornerScores)
      try c.encodeIfPresent(pointScores, forKey: .pointScores)
      try c.encodeIfPresent(points, forKey: .points)
      try c.encodeIfPresent(corners, forKey: .corners)
      try c.encodeIfPresent(forwardSeconds, forKey: .forwardSeconds)
      try c.encode(consistent, forKey: .consistent)
    }

    public init(
      index: Int, requestedTimeSeconds: Double, actualTimeSeconds: Double?, decodeFailure: String?,
      prediction: Prediction?, forwardSeconds: Double? = nil, consistent: Bool = false
    ) {
      self.index = index
      self.requestedTimeSeconds = requestedTimeSeconds
      self.actualTimeSeconds = actualTimeSeconds
      reliable = TableNetD2.isReliable(prediction)
      failureReason = prediction.map(TableNetD2.frameFailure) ?? (decodeFailure ?? "missing_frame")
      presence = prediction?.presence
      truncation = prediction?.truncation
      visibility = prediction?.visibility
      cornerScores = prediction?.cornerScores
      pointScores = prediction?.pointScores
      points = prediction?.points?.map { [$0.x, $0.y] }
      corners = prediction?.corners.map { [$0.x, $0.y] }
      self.forwardSeconds = prediction == nil ? nil : forwardSeconds
      self.consistent = consistent
    }
  }

  public struct Aggregation: Codable, Sendable, Equatable {
    public var reliableCount: Int
    public var consistentCount: Int
    public var tolerancePixels: Double
    public var corners: [[Double]]
    enum CodingKeys: String, CodingKey {
      case corners, reliableCount = "reliable_count", consistentCount = "consistent_count"
      case tolerancePixels = "tolerance_pixels"
    }
    public init(reliableCount: Int, consistentCount: Int, tolerancePixels: Double, corners: [[Double]]) {
      self.reliableCount = reliableCount
      self.consistentCount = consistentCount
      self.tolerancePixels = tolerancePixels
      self.corners = corners
    }
  }

  /// The part of native `table_analysis` v3 the worker knows; Main adds the model identity.
  public struct NativeTableAnalysis: Codable, Sendable, Equatable {
    public var hdr: Bool
    public var sampling: [SampleRecord]
    public var aggregation: Aggregation
    public init(hdr: Bool, sampling: [SampleRecord], aggregation: Aggregation) {
      self.hdr = hdr
      self.sampling = sampling
      self.aggregation = aggregation
    }
  }

  /// `view_selection.samples` with decode-level failures (duplicate_pts, missing_frame) winning.
  public static func viewSamples(
    _ decision: [ViewSample], requested: [Double], actual: [Double?], decodeFailures: [String?]
  ) -> [ViewSample] {
    decision.enumerated().map { index, value in
      var entry = value
      entry.requestedTimeSeconds = requested.indices.contains(index) ? requested[index] : nil
      entry.actualTimeSeconds = actual.indices.contains(index) ? actual[index] : nil
      if decodeFailures.indices.contains(index), let reason = decodeFailures[index] { entry.failureReason = reason }
      return entry
    }
  }
}
