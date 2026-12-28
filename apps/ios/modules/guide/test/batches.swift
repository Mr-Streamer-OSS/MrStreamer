import Foundation
import SQLite3

extension GuideFixtures {
  /// Rows are committed in batches. Where a batch ends never shows in the guide it makes, and a full
  /// disk or a cancel stops an import inside a batch as well as at its commit.
  static func batches(_ root: URL, _ now: Double) throws {
    let fm = FileManager.default
    let folder = root.appendingPathComponent("batches", isDirectory: true)
    try fm.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: folder) }
    let disk = try GuideDisk(root: folder)
    let from = now - 86400000, until = now + 7 * 86400000
    let file = folder.appendingPathComponent("guide.sqlite")

    for batch in [0, -1] {
      var refused: String?
      do { _ = try GuideIndex(file, job: GuideJob("batch-refused", "fixture"), disk: disk, create: true, batch: batch) }
      catch let error as GuideFailure { refused = error.code }
      try require(refused == "batch" && !fm.fileExists(atPath: file.path), "batch-refused-" + String(batch))
    }

    /// The rows another connection finds committed.
    func committed(_ rows: String = "raw") throws -> Int {
      var db: OpaquePointer?, statement: OpaquePointer?
      defer { sqlite3_finalize(statement); sqlite3_close(db) }
      guard sqlite3_open_v2(file.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK,
            sqlite3_prepare_v2(db, "SELECT count(*) FROM " + rows, -1, &statement, nil) == SQLITE_OK,
            sqlite3_step(statement) == SQLITE_ROW else { throw GuideFailure("batch-reader") }
      return Int(sqlite3_column_int(statement, 0))
    }
    try {
      let index = try GuideIndex(file, job: GuideJob("batch-size", "fixture"), disk: disk, create: true)
      for n in 0..<8191 { try index.insert("c", now + Double(n) * 60000, nil, "News", nil) }
      try require(try committed() == 0, "batch-early-commit")
      try index.insert("c", now + 8191 * 60000, nil, "News", nil)
      try require(try committed() == 8192, "batch-commit")
    }()
    try fm.removeItem(at: file)

    // Time-ordered over 40 channels, with missing stops, overlaps, repeated starts, and programmes
    // over before the kept days, whose repeats fall in another batch than the row they repeat.
    func build(_ batch: Int) throws -> Data {
      let job = GuideJob("batch-same", "fixture")
      let index = try GuideIndex(file, job: job, disk: disk, create: true, batch: batch)
      for n in 0..<20000 {
        let start = from - 3600000 + Double(n / 40) * 1200000
        try index.insert("c" + String(n % 40), start, n % 3 == 0 ? nil : start + Double(n % 5) * 600000, "Slot " + String(n), n % 7 == 0 ? nil : "Details " + String(n))
        if n >= 9000 && n % 11 == 0 { try index.insert("c" + String(n % 40), start - 9000 / 40 * 1200000, nil, "Repeat", nil) }
      }
      _ = try index.finish(now: now, from: from, until: until)
      try require(try committed("programmes WHERE title='Repeat'") == 0, "batch-first-start-wins-" + String(batch))
      let bytes = try Data(contentsOf: file)
      try fm.removeItem(at: file)
      return bytes
    }
    let whole = try build(Int.max)
    for batch in [1000, 512, GuideIndex.batch] {
      try require(try build(batch) == whole, "batch-output-" + String(batch))
    }

    // Small rows stay in SQLite's cache, so nothing is written until their commit: a batch's, or
    // the last one, which finish makes. Large rows outgrow the cache and are written inside a batch.
    for (fault, code) in [("full", "disk"), ("cancel", "cancelled")] {
      for place in ["inside", "commit", "last"] {
        let label = "batch-" + fault + "-" + place
        let text = place == "inside" ? String(repeating: "x", count: 2000) : nil
        var failed: String?
        var phases = Set<String>()
        do {
          let index = try GuideIndex(file, job: GuideJob(label, "fixture"), disk: disk, create: true, batch: place == "inside" ? 4000 : 1000)
          for n in 0..<(place == "inside" ? 1 : 1999) { try index.insert("c", now + Double(n) * 60000, nil, "News", text) }
          try require(try committed() == (place == "inside" ? 0 : 1000), label + "-earlier-batch")
          disk.setPolicy { request in
            if request.growth == 0 { return GuideIOLimits() }
            phases.insert(request.phase)
            return fault == "cancel" ? GuideIOLimits(cancel: true) : GuideIOLimits(total: request.used)
          }
          defer { disk.setPolicy(nil) }
          do {
            if place == "inside" { for n in 1..<3999 { try index.insert("c", now + Double(n) * 60000, nil, "News", text) } }
            else if place == "commit" { try index.insert("c", now + 1999 * 60000, nil, "News", nil) }
            else { _ = try index.finish(now: now, from: from, until: until) }
          } catch let error as GuideFailure { failed = error.code }
        }
        try require(failed == code && phases == ["parse"], label)
        try require(disk.inspect().open_files == 0, label + "-closed")
        for left in try guideFiles(folder) { try fm.removeItem(at: left) }
      }
    }
    print("PASS batches: committed each 8,192 rows, same guide whatever the batch, full disk and cancel inside a batch, at its commit and at the last")
  }
}
