import Foundation
import SQLite3

private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
final class GuideIndex {
  /// Rows a commit: each one syncs the disk, and one for the whole guide would hold more memory.
  static let batch = 8_192
  private var db: OpaquePointer?
  private let job: GuideJob
  private let disk: GuideDisk
  private let file: URL
  private let connection: GuideConnection
  private var insertStatement: OpaquePointer?
  private var count = 0
  private let batch: Int
  init(_ file: URL, job: GuideJob, disk: GuideDisk, create: Bool, batch: Int = GuideIndex.batch) throws {
    guard batch > 0 else { throw GuideFailure("batch") }
    self.job = job; self.disk = disk; self.file = file; self.batch = batch
    self.connection = try GuideConnection(disk: disk, job: job)
    let flags = create ? SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE : SQLITE_OPEN_READONLY
    let openCode = sqlite3_open_v2(file.path, &db, flags | SQLITE_OPEN_NOMUTEX, connection.name)
    guard openCode == SQLITE_OK else { sqlite3_close(db); db = nil; throw sqliteFailure(openCode) }
    sqlite3_progress_handler(db, 1000, { context in
      guard let context = context else { return 1 }
      let job = Unmanaged<GuideJob>.fromOpaque(context).takeUnretainedValue()
      return (try? job.check()) == nil ? 1 : 0
    }, Unmanaged.passUnretained(job).toOpaque())
    if !create { connection.clearReadError() }
    try execute("PRAGMA mmap_size=0; PRAGMA cache_size=-2048; PRAGMA temp_store=FILE; PRAGMA threads=0;", validation: !create)
    if create {
      try execute("PRAGMA journal_mode=DELETE; PRAGMA temp_store=FILE; PRAGMA cache_size=-2048; PRAGMA page_size=4096; PRAGMA max_page_count=8192; PRAGMA user_version=1; CREATE TABLE raw(channel TEXT NOT NULL,start REAL NOT NULL,stop REAL,title TEXT NOT NULL,description TEXT,PRIMARY KEY(channel,start)); BEGIN IMMEDIATE;")
      insertStatement = try prepare("INSERT OR IGNORE INTO raw VALUES(?,?,?,?,?)")
    } else {
      let schema = try prepare("PRAGMA user_version", validation: true); defer { sqlite3_finalize(schema) }
      let step = sqlite3_step(schema)
      if step != SQLITE_ROW {
        if step == SQLITE_DONE && !connection.readError { throw GuideFailure("disk", corrupt: true) }
        throw sqliteFailure(step, validation: true)
      }
      if connection.readError { throw GuideFailure("disk", corrupt: false) }
      if sqlite3_column_int(schema, 0) != 1 { throw GuideFailure("disk", corrupt: true) }
    }
  }
  deinit { close() }
  private func close() {
    // Finalize even a statement whose bind/prepare path failed before its local defer.
    if let db = db {
      while let statement = sqlite3_next_stmt(db, nil) { sqlite3_finalize(statement) }
      sqlite3_close(db)
      self.db = nil; insertStatement = nil
    }
  }
  private func sqliteFailure(_ code: Int32, validation: Bool = false) -> GuideFailure {
    if connection.readError { return GuideFailure("disk", corrupt: false) }
    let primary = code & 0xFF
    let corrupt = primary == SQLITE_CORRUPT || primary == SQLITE_NOTADB || (validation && primary == SQLITE_ERROR)
    return GuideFailure("disk", corrupt: corrupt)
  }
  private func prepare(_ sql: String, validation: Bool = false) throws -> OpaquePointer {
    var statement: OpaquePointer?
    let code = sqlite3_prepare_v2(db, sql, -1, &statement, nil)
    if code != SQLITE_OK { throw sqliteFailure(code, validation: validation) }
    guard let statement = statement else { throw GuideFailure("disk") }; return statement
  }
  func execute(_ sql: String, validation: Bool = false) throws {
    try job.check()
    let code = sqlite3_exec(db, sql, nil, nil, nil)
    if code != SQLITE_OK { try job.check(); throw sqliteFailure(code, validation: validation) }
  }
  private func bind(_ statement: OpaquePointer, _ position: Int32, _ value: String?) throws {
    let result: Int32
    if let value = value { result = sqlite3_bind_text(statement, position, value, -1, transient) }
    else { result = sqlite3_bind_null(statement, position) }
    if result != SQLITE_OK { throw GuideFailure("disk") }
  }
  func insert(_ channel: String, _ start: Double, _ stop: Double?, _ title: String, _ description: String?) throws {
    guard let statement = insertStatement else { throw GuideFailure("disk") }
    sqlite3_reset(statement); sqlite3_clear_bindings(statement)
    try bind(statement, 1, channel); sqlite3_bind_double(statement, 2, start)
    if let stop = stop { sqlite3_bind_double(statement, 3, stop) } else { sqlite3_bind_null(statement, 3) }
    try bind(statement, 4, title); try bind(statement, 5, description)
    if sqlite3_step(statement) != SQLITE_DONE { try job.check(); throw GuideFailure("disk") }
    count += 1
    if count % batch == 0 { try job.check(); try execute("COMMIT; BEGIN IMMEDIATE;") }
  }
  func finish(now: Double, from: Double, until: Double) throws -> Double {
    sqlite3_finalize(insertStatement); insertStatement = nil
    try execute("COMMIT; BEGIN IMMEDIATE;")
    connection.phase = "normalize"
    // First duplicate start wins. Missing stops use next start; overlaps end there. Stops are set in
    // the table the rows came in: a second one would count against the same database limit. Rows that
    // are dropped anyway get none: with one, fewer fit a page, and many together would pass the limit.
    let next = "(SELECT min(start) FROM raw AS later WHERE later.channel=raw.channel AND later.start>raw.start)"
    for sql in ["UPDATE raw SET stop=CASE WHEN \(next)>?1 AND \(next)-start>=60000 THEN \(next) END WHERE start<?2 AND (stop IS NULL OR stop>\(next))",
                "DELETE FROM raw WHERE stop IS NULL OR stop-start<60000 OR stop<=?1 OR start>=?2"] {
      let statement = try prepare(sql)
      sqlite3_bind_double(statement, 1, from); sqlite3_bind_double(statement, 2, until)
      let code = sqlite3_step(statement)
      sqlite3_finalize(statement)
      if code != SQLITE_DONE { try job.check(); throw GuideFailure("disk") }
    }
    try execute("COMMIT;")
    let last: Double = try {
      let summary = try prepare("SELECT count(*),count(DISTINCT channel),max(stop) FROM raw")
      defer { sqlite3_finalize(summary) }
      if sqlite3_step(summary) != SQLITE_ROW { throw GuideFailure("disk") }
      if sqlite3_column_int(summary, 0) == 0 { throw GuideFailure(count == 0 ? "empty" : "ended") }
      if sqlite3_column_int(summary, 1) > GuideBudget.channels { throw GuideFailure("rows") }
      let last = sqlite3_column_double(summary, 2)
      if last <= now { throw GuideFailure("ended") }
      return last
    }()
    try execute("ALTER TABLE raw RENAME TO programmes;")
    connection.phase = "finalize"
    // VACUUM INTO materializes compaction in an owned file instead of relying on the
    // plain VACUUM transient pager's spill policy. Only an unpublished candidate is replaced.
    let compact = file.deletingLastPathComponent().appendingPathComponent(UUID().uuidString + ".vacuum")
    defer { try? FileManager.default.removeItem(at: compact) }
    let vacuum = try prepare("VACUUM INTO ?")
    do { try bind(vacuum, 1, compact.path) } catch { sqlite3_finalize(vacuum); throw error }
    let vacuumed = sqlite3_step(vacuum)
    sqlite3_finalize(vacuum)
    if vacuumed != SQLITE_DONE { try job.check(); throw GuideFailure("disk") }
    try job.check()
    close()
    try {
      let verified = try GuideIndex(compact, job: job, disk: disk, create: false)
      try verified.integrity()
    }()
    try disk.replace(compact, with: file)
    return last
  }
  func integrity() throws {
    connection.clearReadError()
    let statement = try prepare("PRAGMA quick_check", validation: true); defer { sqlite3_finalize(statement) }
    let step = sqlite3_step(statement)
    guard step == SQLITE_ROW else {
      if step == SQLITE_DONE && !connection.readError { throw GuideFailure("disk", corrupt: true) }
      throw sqliteFailure(step, validation: true)
    }
    if connection.readError { throw GuideFailure("disk", corrupt: false) }
    guard let value = sqlite3_column_text(statement, 0) else {
      let err = sqlite3_errcode(db)
      throw err != SQLITE_OK ? sqliteFailure(err, validation: true) : GuideFailure("disk", corrupt: true)
    }
    guard String(cString: value) == "ok" else { throw GuideFailure("disk", corrupt: true) }
  }
  func query(ids: [String], at: Double, mode: String, from: Double, until: Double, after: Double) throws -> [String: Any] {
    let started = ProcessInfo.processInfo.systemUptime
    guard ids.count <= 128, ids.allSatisfy({ $0.utf8.count <= 512 }), ["listing", "day", "detail"].contains(mode), at.isFinite, from.isFinite, until.isFinite, after.isFinite else { throw GuideFailure("reply") }
    var selected: String?
    for id in ids {
      let test = try prepare("SELECT 1 FROM programmes WHERE channel=? AND stop>? LIMIT 1")
      try bind(test, 1, id); sqlite3_bind_double(test, 2, at)
      let found = sqlite3_step(test) == SQLITE_ROW; sqlite3_finalize(test)
      if found { selected = id; break }
    }
    guard let selected = selected else { return ["guideId": NSNull(), "rows": [], "more": false] }
    let sql: String
    switch mode {
    case "listing": sql = "SELECT start,stop,title,description FROM programmes WHERE channel=? AND stop>? ORDER BY start LIMIT 2"
    case "detail": sql = "SELECT start,stop,title,description FROM programmes WHERE channel=? AND start=? LIMIT 1"
    default:
      if until <= from || until - from > 26 * 3600000 { throw GuideFailure("time") }
      sql = "SELECT start,stop,title,NULL FROM programmes WHERE channel=? AND stop>? AND start<? AND start>? ORDER BY start LIMIT 129"
    }
    let statement = try prepare(sql); defer { sqlite3_finalize(statement) }
    try bind(statement, 1, selected)
    sqlite3_bind_double(statement, 2, mode == "listing" ? at : mode == "detail" ? after : from)
    if mode == "day" { sqlite3_bind_double(statement, 3, until); sqlite3_bind_double(statement, 4, after) }
    var rows = [[String: Any]]()
    var more = false
    while true {
      try job.check()
      if ProcessInfo.processInfo.systemUptime - started > 2 { throw GuideFailure("time") }
      let code = sqlite3_step(statement)
      if code == SQLITE_DONE { break }
      if code != SQLITE_ROW { try job.check(); throw GuideFailure("disk") }
      if rows.count == 128 { more = true; break }
      guard let title = sqlite3_column_text(statement, 2) else { throw GuideFailure("disk") }
      let description = sqlite3_column_text(statement, 3).map { String(cString: $0) }
      rows.append(["start": sqlite3_column_double(statement, 0), "stop": sqlite3_column_double(statement, 1), "title": String(cString: title), "description": description as Any? ?? NSNull()])
    }
    let result: [String: Any] = ["guideId": selected, "rows": rows, "more": more]
    if try JSONSerialization.data(withJSONObject: result).count > 1024 * 1024 { throw GuideFailure("reply") }
    return result
  }
  /// The guide ids with a programme not ended at `at`: at most `GuideBudget.channels`.
  func current(at: Double) throws -> [String: Any] {
    let started = ProcessInfo.processInfo.systemUptime
    guard at.isFinite else { throw GuideFailure("reply") }
    let statement = try prepare("SELECT DISTINCT channel FROM programmes WHERE stop>?"); defer { sqlite3_finalize(statement) }
    sqlite3_bind_double(statement, 1, at)
    var ids = [String]()
    while true {
      try job.check()
      if ProcessInfo.processInfo.systemUptime - started > 2 { throw GuideFailure("time") }
      let code = sqlite3_step(statement)
      if code == SQLITE_DONE { break }
      if code != SQLITE_ROW { try job.check(); throw GuideFailure("disk") }
      guard let channel = sqlite3_column_text(statement, 0) else { throw GuideFailure("disk") }
      ids.append(String(cString: channel))
    }
    let result: [String: Any] = ["ids": ids]
    if try JSONSerialization.data(withJSONObject: result).count > 1024 * 1024 { throw GuideFailure("reply") }
    return result
  }
  /// The first `limit` programmes on `ids`, not ended at `at`, whose title `guideFold` folds to
  /// hold each of `words`: on now first, then by start. Titles programmes repeat are folded once,
  /// and none of a programme that would come after a full list.
  func search(ids: [String], words: [String], at: Double, limit: Int) throws -> [String: Any] {
    let started = ProcessInfo.processInfo.systemUptime
    guard ids.count <= 65536, ids.allSatisfy({ $0.utf8.count <= 512 }), (1...160).contains(words.count), words.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 32768 }), (1...50).contains(limit), at.isFinite else { throw GuideFailure("reply") }
    typealias Found = (channel: String, start: Double, stop: Double, title: String)
    let wanted = Set(ids)
    let needles = words.map { Array(guideFold($0).unicodeScalars) }
    var folded = [String: Bool]()
    var best = [Found]()
    let before = { (a: Found, b: Found) -> Bool in
      let early = a.start <= at, late = b.start <= at
      return early != late ? early : a.start != b.start ? a.start < b.start : a.channel < b.channel
    }
    let statement = try prepare("SELECT channel,start,stop,title FROM programmes WHERE stop>?"); defer { sqlite3_finalize(statement) }
    sqlite3_bind_double(statement, 1, at)
    while true {
      try job.check()
      if ProcessInfo.processInfo.systemUptime - started > 2 { throw GuideFailure("time") }
      let code = sqlite3_step(statement)
      if code == SQLITE_DONE { break }
      if code != SQLITE_ROW { try job.check(); throw GuideFailure("disk") }
      guard let channel = sqlite3_column_text(statement, 0), let text = sqlite3_column_text(statement, 3) else { throw GuideFailure("disk") }
      let id = String(cString: channel)
      guard wanted.contains(id) else { continue }
      var found: Found = (id, sqlite3_column_double(statement, 1), sqlite3_column_double(statement, 2), "")
      // Rows come in no set order, so a later one can still come before the last.
      if best.count == limit, let last = best.last, !before(found, last) { continue }
      let title = String(cString: text)
      let matches = folded[title] ?? { let value = Array(guideFold(title).unicodeScalars); return needles.allSatisfy { guideHolds(value, $0) } }()
      folded[title] = matches
      guard matches else { continue }
      found.title = title
      best.insert(found, at: best.firstIndex(where: { before(found, $0) }) ?? best.count)
      if best.count > limit { best.removeLast() }
    }
    let result: [String: Any] = ["rows": best.map { ["guideId": $0.channel, "start": $0.start, "stop": $0.stop, "title": $0.title] as [String: Any] }]
    if try JSONSerialization.data(withJSONObject: result).count > 1024 * 1024 { throw GuideFailure("reply") }
    return result
  }
}

/// `text` as core text.ts `normalize` folds it for search: compatibility-decomposed without
/// marks, lowercase, and each run of what is no letter or digit one space, none at either end.
func guideFold(_ text: String) -> String {
  // Plain ASCII, as most titles are, has no marks or compatibility forms to take apart.
  var folded = [UInt8]()
  folded.reserveCapacity(text.utf8.count)
  var gap = false
  for byte in text.utf8 {
    switch byte {
    case 0x80...: return guideFoldUnicode(text)
    case 0x30...0x39, 0x41...0x5A, 0x61...0x7A: // 0-9, A-Z, a-z
      if gap && !folded.isEmpty { folded.append(0x20) }
      gap = false
      folded.append(byte < 0x41 ? byte : byte | 0x20)
    default: gap = true
    }
  }
  return String(decoding: folded, as: UTF8.self)
}

/// `guideFold` for any text. Foundation's contextual lowercase keeps a word-final sigma, as
/// JavaScript does.
func guideFoldUnicode(_ text: String) -> String {
  var bare = String.UnicodeScalarView()
  for scalar in text.decomposedStringWithCompatibilityMapping.unicodeScalars {
    switch scalar.properties.generalCategory {
    case .nonspacingMark, .spacingMark, .enclosingMark: continue
    default: bare.append(scalar)
    }
  }
  var folded = String.UnicodeScalarView()
  var gap = false
  for scalar in (String(bare) as NSString).lowercased.unicodeScalars {
    switch scalar.properties.generalCategory {
    case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber, .letterNumber, .otherNumber:
      if gap && !folded.isEmpty { folded.append(" ") }
      gap = false
      folded.append(scalar)
    default: gap = true
    }
  }
  return String(folded)
}

/// Whether `text` holds `word` scalar by scalar, as JS `includes` finds part of a syllable too.
func guideHolds(_ text: [Unicode.Scalar], _ word: [Unicode.Scalar]) -> Bool {
  guard let head = word.first else { return true }
  guard word.count <= text.count else { return false }
  for start in 0...(text.count - word.count) where text[start] == head {
    if text[start..<start + word.count].elementsEqual(word) { return true }
  }
  return false
}
