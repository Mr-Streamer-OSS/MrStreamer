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
    func asked(_ route: String) throws -> String { try fetch(base, "/asked" + route) }
    /** The encodings `work` asked for `route` in. */
    func asking(_ route: String, _ work: () throws -> Void) throws -> String {
      let before = try asked(route); try work()
      return try asked(route).dropFirst(before.count).trimmingCharacters(in: .whitespaces)
    }
    // What URLSession can't read is asked for once more, uncompressed, and nothing else is.
    for route in ["/plain-as-gzip", "/gzip-parts", "/gzip-cut"] {
      let encodings = try asking(route) { try require(try value(prepare(route))["kind"] as? String == "candidate", "uncompressed" + route) }
      try require(encodings == "gzip identity", "asked-twice" + route)
    }
    for (route, code, expected) in [("/plain-as-gzip-always", "gzip", "gzip identity"), ("/cut-http-gzip", "gzip", "gzip identity"), ("/gzip-script", "xml", "gzip"), ("/gzip-500", "http", "gzip"), ("/gzip-long", "body", "gzip"), ("/malformed", "xml", "gzip"), ("/login", "login", "gzip")] {
      let encodings = try asking(route) { try require(try prepare(route)["error"] as? String == code, "refused" + route) }
      try require(encodings == expected, "asked" + route)
    }
    let cancelled = try asking("/gzip-slow") {
      let before = try asked("/gzip-slow"), done = DispatchSemaphore(value: 0)
      var result = [String: Any]()
      owner.begin(lease, "cancel-gzip")
      owner.prepareAsync(lease, "cancel-gzip", base + "/gzip-slow", [:], [], [], now, now - 86400000, now + 7 * 86400000) { result = $0; done.signal() }
      let until = ProcessInfo.processInfo.systemUptime + 5
      while try asked("/gzip-slow") == before { try require(ProcessInfo.processInfo.systemUptime < until, "cancel-gzip-started") }
      try drain(owner, "cancel-gzip")
      try require(done.wait(timeout: .now() + 3) == .success && result["kind"] as? String == "cancelled", "cancel-gzip")
    }
    try require(cancelled == "gzip", "asked-after-cancel")

    let folder = root.appendingPathComponent("downloads", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let disk = try GuideDisk(root: folder)
    func saved(_ route: String) throws -> Int? {
      let spool = folder.appendingPathComponent(UUID().uuidString), closed = spool.appendingPathExtension("closed")
      defer { try? FileManager.default.removeItem(at: closed) }
      do { _ = try GuideDownload.fetch(job: GuideJob("download", "fixture"), file: spool, disk: disk, base + route, [:]) }
      catch let error as GuideFailure where error.code == "body" { return nil }
      return try closed.resourceValues(forKeys: [.fileSizeKey]).fileSize
    }
    // 40 MiB unpacked is under a megabyte on the wire, which Android takes too.
    try require(try saved("/gzip-40") == 40 * 1024 * 1024 + 5, "gzip-unpacked-past-wire-limit")
    try require(try saved("/gzip-65") == nil, "gzip-unpacked-limit")
    try require(try saved("/gzip-long") == nil, "gzip-wire-limit")
    try require(try saved("/plain-33") == nil, "plain-wire-limit")
    // Asking twice takes no longer than asking once may.
    let hurried = GuideJob("download", "fixture"); hurried.limit(seconds: 1)
    let late = try asking("/gzip-then-slow") {
      do { _ = try GuideDownload.fetch(job: hurried, file: folder.appendingPathComponent("late"), disk: disk, base + "/gzip-then-slow", [:]); throw GuideFailure("late-guide") }
      catch let error as GuideFailure { try require(error.code == "time", "one-deadline") }
    }
    try require(late == "gzip identity", "asked-late")
    try require(try guideFiles(folder).isEmpty, "refused-download-cleanup")
    print("PASS URLSession-unpacked answers: gzip asked, once more uncompressed only when unreadable and within its deadline, cut off refused, 40 MiB unpacked taken, past 64 MiB unpacked or 32 MiB sent refused")
  }
}
