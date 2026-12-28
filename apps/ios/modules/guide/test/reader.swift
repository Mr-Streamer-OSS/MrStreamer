import Foundation

/** The reader's shortcuts against the rules they stand in for. */
extension GuideFixtures {
  static func readerRules(_ root: URL) throws {
    try cleanText()
    try timestamps()
    try logins()
    let folder = root.appendingPathComponent("reader", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try markup(folder)
    try savedText(folder)
    print("PASS reader: white space, dates against Foundation's calendar, login spellings, markup over read borders and at its limits")
  }

  static func cleanText() throws {
    for (text, clean) in [
      ("  a \t\r\n b\u{85}\u{A0}c\u{1680}d\u{2003}\u{2028}\u{2029}\u{202F}\u{205F}e\u{3000}", "a b c d e"), (" \n ", ""), ("", ""),
      ("Één à  l’été", "Één à l’été"), ("a\u{200B} \u{1C}b", "a\u{200B} \u{1C}b"),
      // A mark goes with the space it follows, and a space stays with U+0600.
      ("a \u{301}b", "a b"), ("a \u{200D}b", "a b"), ("a \u{1F3FB}b", "a b"), ("a\u{3000}\u{903} b", "a b"), ("a\n\u{301}b", "a \u{301}b"),
      ("\u{301}a  b", "\u{301}a b"), ("\u{600} a", "\u{600} a"), ("\u{600}  a", "\u{600}  a"), ("a \u{600}\u{3000}", "a \u{600}\u{3000}"),
    ] {
      for kind in [text, NSString(string: text) as String] { try require(guideClean(kind).utf8.elementsEqual(clean.utf8), "clean-" + text.debugDescription) }
    }
    for (most, clean) in [(0, ""), (2, "éb"), (3, "éb "), (4, "éb c"), (5, "éb c")] { try require(guideClean(" éb  c ", most) == clean, "clean-most-\(most)") }
    for (most, clean) in [(1, "a"), (2, "a "), (3, "a b")] { try require(guideClean("a \u{301}b", most) == clean, "clean-marked-most-\(most)") }
    // One still backed by NSString finds "abc" here.
    try require(!guideClean(NSString(string: "\u{300}abc\u{200D}") as String).contains("abc"), "clean-native")
  }

  static func timestamps() throws {
    var calendar = Calendar(identifier: .gregorian); calendar.timeZone = TimeZone(secondsFromGMT: 0)!
    // Every month's start and end, either side of the end of the Julian calendar and far ahead.
    for year in Array(1580...1586) + Array(1896...2104) + [2400, 9999] {
      for month in 1...12 {
        for day in [1, 28, 29, 30, 31] {
          let parts = DateComponents(year: year, month: month, day: day, hour: 23, minute: 5, second: 59)
          let date = calendar.date(from: parts)!
          let real = calendar.component(.month, from: date) == month
          let text = String(format: "%04d%02d%02d230559 -0130", year, month, day)
          try require(guideTime(text) == (real ? (date.timeIntervalSince1970 + 5400) * 1000 : nil), "date-" + text)
        }
      }
    }
    for (text, time) in [
      ("19700101", 0), ("1970010101", 3600000), ("197001010001", 60000), ("19691231235959", -1000), ("\t19700101 \n+0001 ", -60000),
      ("19700101 \u{301}-0001", 60000), ("19700101\u{A0}+2359", -86340000),
    ] as [(String, Double)] { try require(guideTime(text) == time, "time-" + text.debugDescription) }
    for text in [
      "", " ", "1970", "197001010", "19700001", "19701301", "19700100", "19700132", "1970010124", "197001010060", "19700101000060", "00000101",
      "19700101+0000", "19700101 0000", "19700101 +000", "19700101 +00000", "19700101 +2400", "19700101 +0060", "19700101 +0000 x", "19700101 UTC",
      "1970010\u{661}", "1970010１", "19700101\u{301}", "19700101 \u{2212}0100", "19700101\u{600} +0100",
    ] { try require(guideTime(text) == nil, "no-time-" + text.debugDescription) }
    try require(guideTime(nil) == nil, "no-time")
  }

  static func logins() throws {
    let held: [(String, String)] = [
      ("My s3cret, plain", "s3cret"), ("s%33cret", "s3cret"), ("s%2533cret", "s3cret"), ("%53%252d%2532", "S-2"), ("%c3%A9%C3%a9", "éé"),
      ("a+b", "a b"), ("a%2Bb", "a+b"), ("a+b", "a+b"), ("100%25", "100%"),
      ("cafe\u{301}!", "café"), ("café!", "cafe\u{301}"), ("9\u{212A}", "9K"), ("a\u{37E}b", "a;b"), ("a\u{1FEF}b", "a`b"),
    ]
    for (text, password) in held { try require(GuideLogin(["no", password], []).held(in: text), "held-" + text) }
    // An attribute is backed by NSString, whose search reads other scripts' numerals as digits.
    try require(GuideLogin(["123"], []).held(in: NSString(string: "nr \u{661}\u{662}\u{663}") as String), "held-numerals")
    for (text, password) in [("s3cre t", "s3cret"), ("S3cret", "s3cret"), ("cafe\u{301}", "cafe"), ("caf\u{E8}", "café"), ("", "a"), ("100%", "%25")] {
      try require(!GuideLogin([password], []).held(in: text), "free-" + text)
    }
    for (text, value, whole) in [("on ts.", "ts", false), ("on ts", "ts", true), ("on %74s", "ts", true), ("shots", "ts", false), ("shots|ts", "ts", true), ("é1", "é1", true), ("e\u{301}1", "é1", false)] {
      try require(GuideLogin([], [value]).held(in: text) == whole, "whole-" + text)
    }
    try require(!GuideLogin([], []).held(in: "100% a+b"), "no-login")
  }

  static func markup(_ folder: URL) throws {
    let file = folder.appendingPathComponent("markup.xml")
    func check(_ text: String) throws -> String {
      try Data(text.utf8).write(to: file)
      do { return try guidePreflight(file, GuideJob("markup", "fixture")).map { "\($0)" } ?? "ok" } catch let failure as GuideFailure { return failure.code }
    }
    let doctype = "<!DOCTYPE tv SYSTEM 'a>b'>"
    // Every tag starts before, on or after the border between two reads, 65536 bytes each.
    for back in 0...12 {
      let pad = "<!--" + String(repeating: "x", count: 65536 - 7 - back) + "-->", at = 65536 - back
      for (text, code) in [
        ("<tv><!-- > <a> \" --></tv>", "ok"), ("<tv><![CDATA[ > <a> ]] ' ]]></tv>", "ok"), ("<tv a='>' b=\"/>\"><b/></tv>", "ok"), ("<?p > ?><tv/>", "ok"),
        (doctype + "<tv/>", "\(at..<(at + doctype.utf8.count))"), (doctype + doctype + "<tv/>", "xml"), ("<!doctype tv SYSTEM 'a'><tv/>", "xml"),
        ("<!DOCTYPX tv><tv/>", "xml"), ("<!-x--><tv/>", "xml"), ("<![CDATX[]]><tv/>", "xml"), ("<!><tv/>", "xml"), ("<tv><!-- --></tv", "xml"),
        ("<tv><![CDATA[]]", "xml"), ("<tv></tv></tv>", "xml"), ("<tv>\0</tv>", "xml"),
      ] { try require(try check(pad + text) == code, "markup-\(back)-" + text) }
    }
    try require(try check("<!---->" + "<!--->--><tv/>") == "ok", "short-comments")
    for name in ["programme", "channel"] {
      let around = "<\(name) a='>'></\(name)>".utf8.count
      for (extra, code) in [(0, "ok"), (1, "element")] {
        let half = String(repeating: "x", count: (65536 - around) / 2 - 3), rest = String(repeating: "x", count: (65536 - around) % 2 + 2 + extra)
        try require(try check("<tv><\(name) a='>'>\(half)<b/>\(half)\(rest)</\(name)></tv>") == code, "\(name)-limit-\(extra)")
      }
    }
    for (extra, code) in [(0, "ok"), (1, "element")] {
      let long = String(repeating: "x", count: 65536 + extra)
      try require(try check("<tv>\(long)<a/>\(long)</tv>") == code, "text-limit-\(extra)")
      try require(try check("<tv><\(long.dropLast(3))/></tv>") == code, "tag-limit-\(extra)")
      try require(try check("<!\(long)><tv/>") == "xml", "declaration-limit-\(extra)")
    }
  }

  /** What one programme leaves in the index, or the reader's refusal. */
  static func saved(_ folder: URL, _ programme: String) throws -> String {
    let file = folder.appendingPathComponent("saved.xml"), database = folder.appendingPathComponent("saved.sqlite")
    defer { try? FileManager.default.removeItem(at: database) }
    try Data("<tv>\(programme)</tv>".utf8).write(to: file)
    let disk = try GuideDisk(root: folder), job = GuideJob("saved", "fixture")
    do {
      let index = try GuideIndex(database, job: job, disk: disk, create: true)
      try XmltvReader(index: index, job: job, disk: disk, login: ["viewer", "canary-secret"], uncertain: ["short-sig"]).run(file)
      _ = try index.finish(now: 0, from: -1, until: 86400000)
    } catch let failure as GuideFailure { return failure.code }
    let rows = try GuideIndex(database, job: job, disk: disk, create: false).query(ids: ["one"], at: 0, mode: "detail", from: 0, until: 0, after: 0)["rows"] as! [[String: Any]]
    return rows.map { "\($0["title"]!)|\($0["description"]!)" }.joined(separator: "\n")
  }
  static func savedText(_ folder: URL) throws {
    func programme(_ inside: String, channel: String = "one") -> String { "<programme channel=\"\(channel)\" start=\"19700101 +0000\" stop=\"1970010101\">\(inside)</programme>" }
    let long = String(repeating: "é ", count: 1100)
    for (inside, row) in [
      ("<title> A &amp;\n <![CDATA[ B ]]><!-- x -->C </title><title>Second</title><desc>\t</desc><desc>Later</desc>", "A & B C|"),
      ("<category>No</category><credits><title>No</title></credits><title>Yes</title>", "Yes|<null>"),
      ("<title>\(long)</title><desc>\(long)</desc>", long.prefix(300) + "|" + long.prefix(2000)),
    ] { try require(try saved(folder, programme(inside)) == row, "saved-" + inside.prefix(40)) }
    for inside in [
      "canary-secret", "x canary&#45;secret", "canary<![CDATA[-sec]]>ret", "canary<!-- -->-secret", "canary%2Dsecret", "c%2561nary%252dsecret", "%63anary-secret+", "a short-sig",
    ] {
      try require(try saved(folder, programme("<title>\(inside)</title>")) == "xml", "refused-title-" + inside)
      try require(try saved(folder, programme("<title>A</title><desc>\(inside)</desc>")) == "xml", "refused-text-" + inside)
    }
    try require(try saved(folder, programme("<title>A</title>", channel: "canary&#45;secret")) == "xml", "refused-channel")
    try require(try saved(folder, programme("<title>canary secret viewer</title>")) == "canary secret viewer|<null>", "accepted-title")
  }
}
