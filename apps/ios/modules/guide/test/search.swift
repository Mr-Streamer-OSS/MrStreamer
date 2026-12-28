import Foundation
import SQLite3

/// Repeatable random numbers, so a failure comes back on the next run.
private struct Seeded: RandomNumberGenerator {
  var state: UInt64
  mutating func next() -> UInt64 {
    state &+= 0x9E3779B97F4A7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
    z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
    return z ^ (z >> 31)
  }
}

extension GuideFixtures {
  private typealias Programme = (channel: String, start: Double, stop: Double, title: String?)

  static func searches(_ root: URL, _ now: Double) throws {
    try folds()
    let folder = root.appendingPathComponent("searches", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try rankings(folder, now)
    try fullList(folder, now)
    print("PASS searches: plain ASCII folds as all text does, the first programmes of random guides, and a missing title, a cancel and two seconds stop a search whose list is full")
  }

  private static func folds() throws {
    func same(_ text: String) throws {
      let short = guideFold(text), full = guideFoldUnicode(text)
      try require(Array(short.utf8) == Array(full.utf8), "fold-" + text.utf8.map { String($0, radix: 16) }.joined(separator: "-"))
    }
    let ascii = (0..<128).map { String(UnicodeScalar(UInt8($0))) }
    // Accents apart and composed, a byte order mark, marks alone, compatibility forms, capitals that
    // lowercase to more or to other letters, a final sigma, other scripts, digits, spaces and an emoji.
    let others = ["é", "e\u{301}", "\u{301}", "\u{20DD}", "\u{FEFF}", "\u{200B}", "\u{200D}", "\u{A0}", "\u{2003}", "\u{80}", "\u{7FF}", "ﬁ", "Ａ", "９", "²", "½", "Ⅳ", "™", "İ", "ß", "K", "Å", "Σ", "ς", "한국", "한", "أخبار", "हिन्दी", "日本", "٣", "–", "’", "📺", "\u{10FFFF}"]
    try same("")
    for a in ascii {
      try same(a)
      for b in ascii { try same(a + b); try same("x" + a + b + "Y") }
      for other in others { for text in [a + other, other + a, "News" + a + other + a + "HD", other + "S" + a] { try same(text) } }
    }
    var random = Seeded(state: 1)
    for round in 0..<20000 {
      let parts = round % 2 == 0 ? ascii : ascii + others + others
      try same((0..<Int.random(in: 1...40, using: &random)).map { _ in parts.randomElement(using: &random)! }.joined())
    }
    // What the bytes become, whatever both folds do.
    try require(guideFold("\0 --BBC One: News@10 [HD]\u{7F}") == "bbc one news 10 hd" && guideFold(" \t\r\n!") == "", "fold-ascii")
    try require(guideFold("\u{FEFF}Caf\u{65}\u{301} NEWS") == "cafe news", "fold-beyond-ascii")
  }

  /// A guide file holding `rows` in this order. One made for a missing title takes it.
  private static func write(_ rows: [Programme], to file: URL) throws {
    try? FileManager.default.removeItem(at: file)
    var db: OpaquePointer?, statement: OpaquePointer?
    defer { sqlite3_finalize(statement); sqlite3_close(db) }
    let titled = rows.allSatisfy { $0.title != nil } ? "NOT NULL" : ""
    guard sqlite3_open(file.path, &db) == SQLITE_OK,
          sqlite3_exec(db, "PRAGMA user_version=1; CREATE TABLE programmes(channel TEXT NOT NULL,start REAL NOT NULL,stop REAL,title TEXT \(titled),description TEXT,PRIMARY KEY(channel,start)); BEGIN", nil, nil, nil) == SQLITE_OK,
          sqlite3_prepare_v2(db, "INSERT INTO programmes VALUES(?,?,?,?,NULL)", -1, &statement, nil) == SQLITE_OK else { throw GuideFailure("search-writer") }
    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    for row in rows {
      sqlite3_reset(statement)
      sqlite3_bind_text(statement, 1, row.channel, -1, transient)
      sqlite3_bind_double(statement, 2, row.start); sqlite3_bind_double(statement, 3, row.stop)
      if let title = row.title { sqlite3_bind_text(statement, 4, title, -1, transient) } else { sqlite3_bind_null(statement, 4) }
      guard sqlite3_step(statement) == SQLITE_DONE else { throw GuideFailure("search-writer") }
    }
    guard sqlite3_exec(db, "COMMIT", nil, nil, nil) == SQLITE_OK else { throw GuideFailure("search-writer") }
  }

  /// Every search answers as folding and sorting the whole guide does.
  private static func rankings(_ folder: URL, _ now: Double) throws {
    let disk = try GuideDisk(root: folder), file = folder.appendingPathComponent("guide.sqlite")
    // Two spellings of one id are two channels to SQLite and one to Swift, so their programmes tie.
    let channels = ["caf\u{E9}", "cafe\u{301}", "\u{C5}", "A\u{30A}", "\u{212B}", "\u{FEFF}one", "one", "One", "two", "zero", "한국", "z"]
    let words = ["News", "NEWS", "n\u{E9}ws", "ne\u{301}ws", "\u{FEFF}News", "Ｎews", "Sport", "sports", "Café", "Cafe\u{301}", "ΟΣ", "ΟΣΑ", "한국", "Weather", "10", "&", "-", "HD"]
    let queries = [["news"], ["n"], ["é"], ["new", "sport"], ["cafe\u{301}"], ["ς"], ["하"], ["weather", "10", "hd"], ["absent"], ["&"]]
    var random = Seeded(state: 2)
    var full = 0, tied = 0
    for round in 0..<60 {
      var rows = [Programme](), taken = Set<[UInt8]>()
      for _ in 0..<Int.random(in: 1...400, using: &random) {
        let channel = channels.randomElement(using: &random)!
        let start = now + Double(Int.random(in: -20...40, using: &random)) * 600000
        guard taken.insert(Array((channel + "\0" + String(start)).utf8)).inserted else { continue }
        let title = (0..<Int.random(in: 1...3, using: &random)).map { _ in words.randomElement(using: &random)! }.joined(separator: " ")
        rows.append((channel, start, start + Double(Int.random(in: 1...12, using: &random)) * 600000, title))
      }
      // Guides list their programmes by time, latest first or in no order at all.
      if round % 3 == 0 { rows.sort { $0.start < $1.start } } else if round % 3 == 1 { rows.sort { $0.start > $1.start } }
      try write(rows, to: file)
      let index = try GuideIndex(file, job: GuideJob("search-random", "fixture"), disk: disk, create: false)
      let ids = channels.filter { _ in Int.random(in: 0..<4, using: &random) > 0 }
      for query in queries {
        let needles = query.map(guideFoldUnicode)
        let wanted = rows.enumerated().filter { _, row in
          let title = Array(guideFoldUnicode(row.title!).unicodeScalars)
          return row.stop > now && ids.contains(row.channel) && needles.allSatisfy { guideHolds(title, Array($0.unicodeScalars)) }
        }.sorted { a, b in
          let x = a.element, y = b.element
          if (x.start <= now) != (y.start <= now) { return x.start <= now }
          if x.start != y.start { return x.start < y.start }
          return x.channel != y.channel ? x.channel < y.channel : a.offset < b.offset
        }.map { $0.element }
        for limit in Set([1, 2, 20, 49, 50, Int.random(in: 1...50, using: &random)]) {
          let found = try index.search(ids: ids, words: query, at: now, limit: limit)["rows"] as! [[String: Any]]
          let expected = wanted.prefix(limit)
          if wanted.count > limit {
            full += 1
            if wanted[limit - 1].start == wanted[limit].start && wanted[limit - 1].channel == wanted[limit].channel { tied += 1 }
          }
          // By their bytes: Swift holds two spellings of one text equal.
          try require(found.count == expected.count && zip(found, expected).allSatisfy { a, b in
            Array((a["guideId"] as! String).utf8) == Array(b.channel.utf8) && Array((a["title"] as! String).utf8) == Array(b.title!.utf8)
              && a["start"] as? Double == b.start && a["stop"] as? Double == b.stop
          }, "search-random-\(round)-\(query.joined(separator: "+"))-\(limit)")
        }
      }
    }
    try require(full > 100 && tied > 10, "search-random-covers-\(full)-\(tied)")
  }

  /// The first row fills a list of one, and none after it can enter.
  private static func fullList(_ folder: URL, _ now: Double) throws {
    let disk = try GuideDisk(root: folder), file = folder.appendingPathComponent("guide.sqlite")
    let text = "News " + String(repeating: "x", count: 1000)
    var rows: [Programme] = (0..<400).map { ("c", now + Double($0) * 60000, now + Double($0 + 1) * 60000, text) }
    func search(_ job: GuideJob = GuideJob("search-full", "fixture"), onRead: ((Int) -> Void)? = nil) throws -> [String: Any] {
      let index = try GuideIndex(file, job: job, disk: disk, create: false)
      var reads = 0
      disk.setReadPolicy { _, _ in reads += 1; onRead?(reads); return false }
      defer { disk.setReadPolicy(nil) }
      return guideResult { try index.search(ids: ["c"], words: ["news"], at: now, limit: 1) }
    }
    try write(rows, to: file)
    var last = 0
    let found = try value(search { last = $0 })["rows"] as! [[String: Any]]
    try require(found.count == 1 && found[0]["start"] as? Double == now && last > 50, "search-full")
    // At the last page only a few rows are left, too few for SQLite's own check on the job.
    let job = GuideJob("search-full-cancel", "fixture")
    try require(try search(job) { if $0 == last { job.cancel() } }["kind"] as? String == "cancelled", "search-full-cancel")
    try require(try search { if $0 == last { Thread.sleep(forTimeInterval: 2.1) } }["error"] as? String == "time", "search-full-time")
    rows[399].title = nil
    try write(rows, to: file)
    try require(try search()["error"] as? String == "disk", "search-full-missing-title")
  }
}
