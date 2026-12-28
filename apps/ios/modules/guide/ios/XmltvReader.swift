import Foundation

/** XML declarations use XML S whitespace, including tabs and CR/LF. Validate the bounded
    declaration grammar before Foundation can select a non-UTF-8 decoder. */
private func guideUTF8Declaration(_ token: [UInt8]) -> Bool {
  guard token.count >= 8, token.suffix(2).elementsEqual([63, 62]) else { return false }
  let end = token.count - 2
  var position = 5, names = [String]()
  func spaces() -> Bool {
    let start = position
    while position < end && [UInt8(9), 10, 13, 32].contains(token[position]) { position += 1 }
    return position > start
  }
  guard spaces() else { return false }
  while position < end {
    let start = position
    while position < end && ((65...90).contains(token[position]) || (97...122).contains(token[position])) { position += 1 }
    let name = String(bytes: token[start..<position], encoding: .utf8) ?? ""
    guard ["version", "encoding", "standalone"].contains(name), !names.contains(name) else { return false }
    if names.isEmpty && name != "version" { return false }
    if name == "encoding" && names.contains("standalone") { return false }
    _ = spaces()
    guard position < end, token[position] == 61 else { return false }; position += 1
    _ = spaces()
    guard position < end, token[position] == 34 || token[position] == 39 else { return false }
    let quote = token[position]; position += 1
    let valueStart = position
    while position < end && token[position] != quote { position += 1 }
    guard position < end, let value = String(bytes: token[valueStart..<position], encoding: .utf8) else { return false }
    position += 1
    if name == "version" && value != "1.0" && value != "1.1" { return false }
    if name == "encoding" && value.lowercased() != "utf-8" { return false }
    if name == "standalone" && value != "yes" && value != "no" { return false }
    names.append(name)
    if position == end { return true }
    guard spaces() else { return false }
  }
  return !names.isEmpty
}

/** Accept only the external XMLTV header grammar. The declaration is blanked before XMLParser,
    so neither an external subset nor an entity can be resolved by the parser. */
private func guideExternalDoctype(_ token: [UInt8]) -> Bool {
  var position = 9 // <!DOCTYPE
  func spaces() -> Bool {
    let start = position
    while position < token.count && [UInt8(9), 10, 13, 32].contains(token[position]) { position += 1 }
    return position > start
  }
  func word() -> String {
    let start = position
    while position < token.count && ((65...90).contains(token[position]) || (97...122).contains(token[position])) { position += 1 }
    return String(bytes: token[start..<position], encoding: .utf8) ?? ""
  }
  func literal() -> Bool {
    guard position < token.count, token[position] == 34 || token[position] == 39 else { return false }
    let quote = token[position]; position += 1
    let start = position
    while position < token.count && token[position] != quote { position += 1 }
    guard position > start, position < token.count,
          String(bytes: token[start..<position], encoding: .utf8) != nil else { return false }
    position += 1
    return true
  }
  guard spaces(), word() == "tv", spaces() else { return false }
  let kind = word()
  guard kind == "SYSTEM" || kind == "PUBLIC", spaces(), literal() else { return false }
  if kind == "PUBLIC" && (!spaces() || !literal()) { return false }
  _ = spaces()
  return position == token.count - 1 && token[position] == 62
}

/** What the "<" being read starts. `declaration` is a "<!" that is none of the three after it yet. */
private enum GuideMarkup { case tag, declaration, comment, cdata, doctype }

/** Bound raw allocations before XMLParser. Returns the one safe external declaration's byte range.
    Subsets, ENTITY, duplicate/late declarations and all other <! markup remain refused. */
func guidePreflight(_ file: URL, _ job: GuideJob) throws -> Range<Int>? {
  let handle = try FileHandle(forReadingFrom: file); defer { try? handle.close() }
  var token = [UInt8](); token.reserveCapacity(GuideBudget.token)
  var inTag = false, quote: UInt8 = 0, markup = GuideMarkup.tag
  var depth = 0, elementDepth = 0, elementBytes = 0, textBytes = 0
  var bytes = 0
  var sawTag = false
  var rootSeen = false
  var offset = 0, tokenStart = 0
  var external: Range<Int>?
  while let data = try handle.read(upToCount: 65536), !data.isEmpty {
    try job.check()
    bytes += data.count
    if bytes > GuideBudget.plain { throw GuideFailure("body") }
    for byte in [UInt8](data) {
      defer { offset += 1 }
      if byte == 0 { throw GuideFailure("xml") } // UTF-16/32 cannot bypass the byte-level guards.
      if elementDepth > 0 {
        elementBytes += 1
        if elementBytes > GuideBudget.token { throw GuideFailure("element") }
      }
      if !inTag {
        if byte == 60 { inTag = true; sawTag = true; tokenStart = offset; token = [byte]; quote = 0; textBytes = 0 }
        else {
          if !sawTag && ![UInt8(9), 10, 13, 32, 239, 187, 191].contains(byte) { throw GuideFailure("xml") }
          textBytes += 1; if textBytes > GuideBudget.token { throw GuideFailure("element") }
        }
        continue
      }
      token.append(byte)
      if token.count > GuideBudget.token { throw GuideFailure("element") }
      if token.count == 2 { markup = byte == 33 ? .declaration : .tag }
      if markup == .declaration {
        if token == [60, 33, 45, 45] { markup = .comment }
        else if token == [60, 33, 91, 67, 68, 65, 84, 65, 91] { markup = .cdata }
        else if token == [60, 33, 68, 79, 67, 84, 89, 80, 69] { markup = .doctype }
        else if token.count == 9 { throw GuideFailure("xml") }
      }
      if markup == .comment {
        if byte != 62 || !token.suffix(3).elementsEqual([45, 45, 62]) { continue }
      } else if markup == .cdata {
        if byte != 62 || !token.suffix(3).elementsEqual([93, 93, 62]) { continue }
      } else {
        if quote != 0 { if byte == quote { quote = 0 }; continue }
        if byte == 34 || byte == 39 { quote = byte; continue }
        if byte != 62 { continue }
      }
      if token.starts(with: [60, 63, 120, 109, 108]), token.count > 5,
         [UInt8(9), 10, 13, 32].contains(token[5]), !guideUTF8Declaration(token) { throw GuideFailure("xml") }
      if markup == .declaration { throw GuideFailure("xml") }
      if markup == .doctype {
        guard !rootSeen, depth == 0, external == nil, guideExternalDoctype(token) else { throw GuideFailure("xml") }
        external = tokenStart..<(offset + 1)
      }
      if markup == .tag && token.count > 2 && token[1] != 63 {
        let closing = token[1] == 47
        let selfClosing = token.count >= 2 && token[token.count - 2] == 47
        if !closing && depth == 0 { rootSeen = true }
        if closing {
          if depth == elementDepth { elementDepth = 0 }
          depth -= 1
          if depth < 0 { throw GuideFailure("xml") }
        } else if !selfClosing {
          depth += 1
          if depth > 32 { throw GuideFailure("depth") }
          if elementDepth == 0 {
            let name = String(bytes: token[1...].prefix { $0 != 32 && $0 != 9 && $0 != 10 && $0 != 13 && $0 != 47 && $0 != 62 }, encoding: .utf8) ?? ""
            if name == "programme" || name == "channel" { elementDepth = depth; elementBytes = token.count }
          }
        }
      }
      inTag = false; token.removeAll(keepingCapacity: true)
    }
  }
  if inTag || depth != 0 { throw GuideFailure("xml") }
  return external
}

/** `text` with one space for each run of white space, none at its ends and at most `most` scalars:
    what splitting it at each Character that `isWhitespace` gives. Read by scalar, which is the same
    unless a space shares its Character, with a mark after it or a sign such as U+0600 before it.
    Always a native String: one still backed by NSString answers `contains` differently. */
func guideClean(_ text: String, _ most: Int = .max) -> String {
  var bytes = [UInt8](); bytes.reserveCapacity(text.utf8.count)
  var last: Unicode.Scalar = " ", lastWhite = true
  for scalar in text.unicodeScalars {
    let white = scalar.value < 128 ? scalar == " " || (9...13).contains(scalar.value) : scalar.properties.isWhitespace
    // No scalar below U+0300 shares its Character with a space.
    if white != lastWhite, last.value >= 0x300 || scalar.value >= 0x300, "\(last)\(scalar)".count == 1 {
      let words = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
      return String(String.UnicodeScalarView(words.unicodeScalars.prefix(most)))
    }
    if !white {
      if lastWhite && !bytes.isEmpty { bytes.append(32) }
      bytes.append(contentsOf: scalar.utf8)
    }
    last = scalar; lastWhite = white
  }
  let clean = String(decoding: bytes, as: UTF8.self)
  return bytes.count <= most ? clean : String(String.UnicodeScalarView(clean.unicodeScalars.prefix(most)))
}

/** XMLTV timestamps are UTC without an offset. A date or time that doesn't exist is refused. */
func guideTime(_ raw: String?) -> Double? {
  guard let raw = raw else { return nil }
  let fields = guideClean(raw).utf8.split(separator: 32)
  guard let first = fields.first else { return nil }
  let digits = Array(first)
  guard [8, 10, 12, 14].contains(digits.count), digits.allSatisfy({ (48...57).contains($0) }) else { return nil }
  func number(_ start: Int, _ count: Int, _ fallback: Int) -> Int {
    if digits.count < start + count { return fallback }
    return digits[start..<(start + count)].reduce(0) { $0 * 10 + Int($1 - 48) }
  }
  var offset = 0
  if fields.count > 2 { return nil }
  if fields.count == 2 {
    let zone = Array(fields[1])
    guard zone.count == 5, (zone[0] == 43 || zone[0] == 45), zone.dropFirst().allSatisfy({ (48...57).contains($0) }) else { return nil }
    let hours = Int(zone[1] - 48) * 10 + Int(zone[2] - 48), minutes = Int(zone[3] - 48) * 10 + Int(zone[4] - 48)
    guard hours <= 23 && minutes < 60 else { return nil }
    offset = (hours * 60 + minutes) * 60 * (zone[0] == 45 ? -1 : 1)
  }
  let year = number(0,4,0), month = number(4,2,1), day = number(6,2,1), hour = number(8,2,0), minute = number(10,2,0), second = number(12,2,0)
  if year >= 1583 {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
    let lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    guard (1...12).contains(month), (1...lengths[month - 1]).contains(day), hour < 24, minute < 60, second < 60 else { return nil }
    let before = year - 1
    let days = before * 365 + before / 4 - before / 100 + before / 400 + lengths[..<(month - 1)].reduce(0, +) + day - 1 - 719162
    return Double(days * 86400 + hour * 3600 + minute * 60 + second - offset) * 1000
  }
  // Before 15 October 1582 Foundation counts by the Julian calendar, and normalizes bad dates.
  var calendar = Calendar(identifier: .gregorian); calendar.timeZone = TimeZone(secondsFromGMT: 0)!
  let components = DateComponents(year: year, month: month, day: day, hour: hour, minute: minute, second: second)
  guard let date = calendar.date(from: components), calendar.component(.year, from: date) == components.year, calendar.component(.month, from: date) == components.month, calendar.component(.day, from: date) == components.day, calendar.component(.hour, from: date) == components.hour, calendar.component(.minute, from: date) == components.minute, calendar.component(.second, from: date) == components.second else { return nil }
  return (date.timeIntervalSince1970 - Double(offset)) * 1000
}

/** Whether `text` holds any of `passwords`, or one of a playlist's `uncertain` values whole
    (`guideWhole`), as written or decoded as percent or form encoding ("+" a space) spells it, up
    to four more decodings, as login-safety.ts holds() reads saved text. Text that still decodes
    after the last counts as holding one. */
func guideHolds(_ text: String, _ passwords: [String], _ uncertain: [String]) -> Bool {
  guard !passwords.isEmpty || !uncertain.isEmpty else { return false }
  var forms: Set<String> = [text]
  var layer = [text]
  let found = { (form: String) in
    passwords.contains(where: { form.contains($0) }) || uncertain.contains(where: { guideWhole(form, $0) })
  }
  for _ in 0...4 {
    if layer.contains(where: found) { return true }
    var next = Set<String>()
    // Only text with an escape or a "+" reads otherwise decoded.
    for form in layer where form.contains("%") || form.contains("+") {
      for read in [guideUnescaped(form), guideUnescaped(form.replacingOccurrences(of: "+", with: " "))] where !forms.contains(read) { next.insert(read) }
    }
    if next.isEmpty { return false }
    forms.formUnion(next)
    layer = Array(next)
  }
  return true
}

/** Whether `value` is in `text` without a name's character (a letter, digit, "-", ".", "_" or
    "~") right before or after it, as core's `whole` reads UTF-16 text: a word, path segment or
    query value of its own, as in `guest|k9x`, but not the `ts` of `index.ts`. */
func guideWhole(_ text: String, _ value: String) -> Bool {
  let text = Array(text.utf16), value = Array(value.utf16)
  guard !value.isEmpty, value.count <= text.count else { return false }
  func name(_ at: Int) -> Bool {
    guard text.indices.contains(at), let scalar = Unicode.Scalar(text[at]) else { return false }
    switch scalar.properties.generalCategory {
    case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
         .decimalNumber, .letterNumber, .otherNumber: return true
    default: return "-._~".unicodeScalars.contains(scalar)
    }
  }
  for at in 0...(text.count - value.count) where text[at] == value[0] && Array(text[at..<(at + value.count)]) == value {
    if !name(at - 1) && !name(at + value.count) { return true }
  }
  return false
}

/** `text` with each percent escape read as a byte and the bytes as UTF-8: bytes that are no
    UTF-8 read as U+FFFD, and a "%" that escapes nothing stays, as in "100%". */
func guideUnescaped(_ text: String) -> String {
  guard text.utf8.contains(37) else { return text }
  let source = Array(text.utf8)
  var bytes = [UInt8]()
  bytes.reserveCapacity(source.count)
  var at = 0
  while at < source.count {
    if source[at] == 37, at + 2 < source.count, let high = hexDigit(source[at + 1]), let low = hexDigit(source[at + 2]) {
      bytes.append(high << 4 | low)
      at += 3
    } else {
      bytes.append(source[at])
      at += 1
    }
  }
  return String(decoding: bytes, as: UTF8.self)
}

private func hexDigit(_ byte: UInt8) -> UInt8? {
  switch byte {
  case 48...57: return byte - 48
  case 65...70: return byte - 55
  case 97...102: return byte - 87
  default: return nil
  }
}

/** A login's values, looked for by byte before `guideHolds` reads a text in full. */
struct GuideLogin {
  /// Every login part after the username: an account's password, or each secret of a playlist link
  /// but a short user it names.
  private let passwords: [String]
  /// A playlist link's query values that may be a token (`Source.uncertain`), refused whole.
  private let uncertain: [String]
  /// The bytes of both, or nil with a password outside ASCII: text equal to it can have other bytes.
  private let bytes: [[UInt8]]?
  init(_ passwords: [String], _ uncertain: [String]) {
    self.passwords = passwords; self.uncertain = uncertain
    bytes = passwords.allSatisfy { $0.utf8.allSatisfy { $0 < 128 } } ? (passwords + uncertain).map { Array($0.utf8) } : nil
  }
  func held(in text: String) -> Bool { mayBeHeld(in: text) && guideHolds(text, passwords, uncertain) }
  /** False only where `guideHolds` finds nothing. True where a value's bytes are there, and where text
      can hold one in other bytes: with a "%" or "+", or a scalar that equals an ASCII one, U+212A (K),
      U+37E (;), U+1FEF (`) and, in NSString's search, the numerals of every script. */
  private func mayBeHeld(in text: String) -> Bool {
    guard let bytes = bytes else { return true }
    let varies: (Unicode.Scalar) -> Bool = {
      $0 == "%" || $0 == "+" || $0.value > 127 && ($0.properties.numericType != nil || "\u{212A}\u{37E}\u{1FEF}".unicodeScalars.contains($0))
    }
    if text.unicodeScalars.contains(where: varies) { return true }
    var text = text
    return text.withUTF8 { text in bytes.contains { memmem(text.baseAddress, text.count, $0, $0.count) != nil } }
  }
}

final class XmltvReader: NSObject, XMLParserDelegate {
  private let index: GuideIndex
  private let job: GuideJob
  private let disk: GuideDisk
  private let login: GuideLogin
  private var stack = [String]()
  private var channel: String?
  private var start: Double?
  private var stop: Double?
  private var title: String?
  private var descriptionText: String?
  private var text = ""
  private var rows = 0
  private var ids = Set<String>()
  private var opened = false
  private var closed = false
  private var failure: Error?
  init(index: GuideIndex, job: GuideJob, disk: GuideDisk, login: [String], uncertain: [String]) { self.index = index; self.job = job; self.disk = disk; self.login = GuideLogin(login.dropFirst().filter { !$0.isEmpty }, uncertain.filter { !$0.isEmpty }) }
  func run(_ file: URL) throws {
    if let external = try guidePreflight(file, job) {
      // Overwrite only the bounded declaration, without a second XML spool or growth.
      // XMLParser sees whitespace rather than a DTD, so the system identifier is never opened.
      let handle = try FileHandle(forUpdating: file)
      defer { try? handle.close() }
      try job.check(); try handle.seek(toOffset: UInt64(external.lowerBound))
      try disk.write(Data(repeating: 32, count: external.count), to: file, handle: handle)
    }
    try job.check()
    guard let stream = InputStream(url: file) else { throw GuideFailure("disk") }
    let parser = XMLParser(stream: stream); parser.delegate = self
    parser.shouldResolveExternalEntities = false
    let parsed = parser.parse()
    if let failure = failure { throw failure }
    try job.check()
    if !parsed || !opened || !closed { throw GuideFailure("xml") }
    if rows == 0 { throw GuideFailure("empty") }
  }
  private func checked(_ parser: XMLParser, _ work: () throws -> Void) {
    do { try job.check(); try work() } catch { failure = error; parser.abortParsing() }
  }
  func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes: [String: String]) {
    checked(parser) {
      if stack.isEmpty {
        guard elementName == "tv", !opened else { throw GuideFailure("xml") }
        opened = true
      }
      if elementName == "programme" {
        rows += 1
        if rows > GuideBudget.rows { throw GuideFailure("rows") }
        guard stack == ["tv"] else { throw GuideFailure("xml") }
        channel = attributes["channel"]
        start = guideTime(attributes["start"]); stop = guideTime(attributes["stop"])
        title = nil; descriptionText = nil
      }
      if elementName == "channel" || elementName == "programme" {
        let id = attributes[elementName == "channel" ? "id" : "channel"] ?? ""
        if !id.isEmpty && id.unicodeScalars.count <= 128 {
          ids.insert(id)
          if ids.count > GuideBudget.channels { throw GuideFailure("rows") }
        }
      }
      stack.append(elementName); text = ""
    }
  }
  func parser(_ parser: XMLParser, foundCharacters string: String) {
    if text.utf8.count + string.utf8.count > GuideBudget.token { failure = GuideFailure("element"); parser.abortParsing(); return }
    text += string
  }
  func parser(_ parser: XMLParser, foundCDATA CDATABlock: Data) {
    guard let string = String(data: CDATABlock, encoding: .utf8) else { failure = GuideFailure("xml"); parser.abortParsing(); return }
    self.parser(parser, foundCharacters: string)
  }
  func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
    checked(parser) {
      if title == nil, stack == ["tv", "programme", "title"] { title = guideClean(text, 300) }
      if descriptionText == nil, stack == ["tv", "programme", "desc"] { descriptionText = guideClean(text, 2000) }
      if elementName == "programme", let id = channel, id.unicodeScalars.count <= 128, !id.isEmpty, let start = start, let title = title, !title.isEmpty, stop == nil || stop! - start >= 60000 {
        // login-safety.ts holds()'s policy: any password anywhere, or an uncertain value whole,
        // as written or percent/form decoded, refuses persistence. Username substrings in
        // ordinary text are allowed. No artwork/URL fields are saved.
        let fields = [id, title, descriptionText ?? ""]
        if fields.contains(where: login.held) { throw GuideFailure("xml") }
        try index.insert(id, start, stop, title, descriptionText)
      }
      if stack == ["tv"] { closed = true }
      if !stack.isEmpty { stack.removeLast() }; text = ""
    }
  }
  func parser(_ parser: XMLParser, resolveExternalEntityName name: String, systemID: String?) -> Data? { failure = GuideFailure("xml"); parser.abortParsing(); return nil }
  func parser(_ parser: XMLParser, foundInternalEntityDeclarationWithName name: String, value: String?) { failure = GuideFailure("xml"); parser.abortParsing() }
  func parser(_ parser: XMLParser, foundExternalEntityDeclarationWithName name: String, publicID: String?, systemID: String?) { failure = GuideFailure("xml"); parser.abortParsing() }
}
