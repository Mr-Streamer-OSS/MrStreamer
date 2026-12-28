import Foundation

extension GuideFixtures {
  /** Answers URLSession unpacks itself: what of them is bounded, and that a cut-off one saves nothing. */
  static func downloads(_ owner: GuideOwner, _ lease: String, _ root: URL, _ base: String, _ now: Double) throws {
    func prepare(_ route: String) throws -> [String: Any] {
      let job = "download-" + UUID().uuidString
      owner.begin(lease, job)
      let result = owner.prepare(lease, job, base + route, [:], [], [], now, now - 86400000, now + 7 * 86400000)
      try drain(owner, job)
      return result
    }
    try require(try value(prepare("/asks-gzip"))["kind"] as? String == "candidate", "asks-gzip")
    // URLSession calls a gzip that ends early complete. The document it holds isn't.
    try require(try prepare("/cut-http-gzip")["error"] as? String == "xml", "cut-http-gzip")

    let folder = root.appendingPathComponent("downloads", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let disk = try GuideDisk(root: folder)
    func saved(_ route: String) throws -> Int? {
      let spool = folder.appendingPathComponent(UUID().uuidString), closed = spool.appendingPathExtension("closed")
      defer { try? FileManager.default.removeItem(at: closed) }
      do { _ = try GuideDownload(job: GuideJob("download", "fixture"), file: spool, disk: disk).run(base + route, [:]) }
      catch let error as GuideFailure where error.code == "body" { return nil }
      return try closed.resourceValues(forKeys: [.fileSizeKey]).fileSize
    }
    // 40 MiB unpacked is under a megabyte on the wire, which Android takes too.
    try require(try saved("/gzip-40") == 40 * 1024 * 1024, "gzip-unpacked-past-wire-limit")
    try require(try saved("/gzip-65") == nil, "gzip-unpacked-limit")
    try require(try saved("/gzip-long") == nil, "gzip-wire-limit")
    try require(try saved("/plain-33") == nil, "plain-wire-limit")
    try require(try guideFiles(folder).isEmpty, "refused-download-cleanup")
    print("PASS URLSession-unpacked answers: gzip asked, cut off refused, 40 MiB unpacked taken, past 64 MiB unpacked or 32 MiB sent refused")
  }
}
