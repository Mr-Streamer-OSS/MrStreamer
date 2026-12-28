package app.mrstreamer.guide

import android.util.Xml
import org.xmlpull.v1.XmlPullParser
import java.io.File
import java.io.ByteArrayOutputStream
import java.time.DateTimeException
import java.time.LocalDateTime
import java.time.ZoneOffset

private val TV = listOf("tv")
private val TITLE = listOf("tv", "programme", "title")
private val DESC = listOf("tv", "programme", "desc")

/** What a pattern's \s matches on Android. No pattern runs for each programme: on Android, a guide's
 * patterns take longer than all the rest of reading it. */
private fun isSpace(char: Char) = when (char) {
  in '!'..'~' -> false
  ' ', in '\t'..'\r', '\u0085', '\u00A0', '\u1680', in '\u2000'..'\u200A', '\u2028', '\u2029', '\u202F', '\u205F', '\u3000' -> true
  else -> false
}
/** [text] trimmed, with each run of spaces in it as a plain one. */
private fun spaced(text: CharSequence): String {
  val value = text.trim()
  return buildString(value.length) {
    for (char in value) if (!isSpace(char)) append(char) else if (!endsWith(' ')) append(' ')
  }
}

/** The number two digits write, or -1. */
private fun two(text: String, at: Int): Int {
  val tens = text[at] - '0'; val ones = text[at + 1] - '0'
  return if (tens in 0..9 && ones in 0..9) tens * 10 + ones else -1
}
/** Seconds east of UTC in Z, +0100 or +01:00. */
private fun zoneOffset(zone: String): Int? {
  if (zone == "Z") return 0
  val colon = if (zone.length == 6 && zone[3] == ':') 1 else 0
  if (zone.length != 5 + colon || zone[0] !in "+-") return null
  val hours = two(zone, 1); val minutes = two(zone, 3 + colon)
  if (hours !in 0..23 || minutes !in 0..59) return null
  return (hours * 60 + minutes) * 60 * if (zone[0] == '-') -1 else 1
}
/** The time a date of 8, 10, 12 or 14 digits says, in the zone after it or else in UTC. */
fun guideTime(value: String?): Long? {
  val text = value?.trim() ?: return null
  var end = 0
  while (end < text.length && text[end] in '0'..'9') end++
  if (end !in 8..14 || end % 2 != 0) return null
  val offset = if (end == text.length) 0 else zoneOffset(text.substring(end).trimStart(::isSpace)) ?: return null
  fun part(at: Int) = if (at < end) two(text, at) else 0
  return try {
    LocalDateTime.of(part(0) * 100 + part(2), part(4), part(6), part(8), part(10), part(12))
      .toEpochSecond(ZoneOffset.UTC).minus(offset) * 1000
  } catch (_: DateTimeException) { null }
}

private fun opens(tag: ByteArray, text: String) = text.indices.all { tag[it].toInt() == text[it].code }
/** Byte-level guard runs before XmlPullParser can allocate a token or resolve markup. */
fun preflight(file: File, job: GuideJob): Pair<Long, Long>? {
  var declarationRange: Pair<Long, Long>? = null
  var token = 0; var text = 0; var depth = 0; var element = 0
  var inTag = false; var quote = 0; var total = 0L
  var rootSeen = false; var external = false
  // The tag being read, from its <. A comment or CDATA section ends at two of its closer and a >.
  val tag = ByteArray(GuideBudget.TOKEN); var closer = 0
  val block = ByteArray(65536); var size = 0; var at = 0
  file.inputStream().use { input ->
    while (true) {
      if (at == size) { size = input.read(block); at = 0; if (size < 0) break }
      val b = block[at++].toInt() and 255
      if (++total % 32768 == 0L) job.check()
      if (total > GuideBudget.PLAIN) throw GuideFailure("body")
      if (b == 0) throw GuideFailure("xml")
      if (depth >= 2 && ++element > GuideBudget.TOKEN) throw GuideFailure("element")
      if (!inTag) {
        if (b == 60) { inTag = true; token = 1; tag[0] = 60; closer = 0; quote = 0; text = 0 }
        else if (++text > GuideBudget.TOKEN) throw GuideFailure("element")
      } else {
        if (++token > GuideBudget.TOKEN) throw GuideFailure("element")
        tag[token - 1] = b.toByte()
        if (token == 4 && opens(tag, "<!--")) closer = 45
        else if (token == 9 && opens(tag, "<![CDATA[")) closer = 93
        if (closer != 0) { if (b == 62 && tag[token - 2].toInt() == closer && tag[token - 3].toInt() == closer) { inTag = false; text = 0 } }
        else if (quote != 0) { if (b == quote) quote = 0 }
        else if (b == 34 || b == 39) quote = b
        else if (b == 62) {
          val markup = tag[1].toInt() == 33 || tag[1].toInt() == 63
          val s = if (markup) String(tag, 1, token - 1, Charsets.ISO_8859_1) else ""
          if (s.startsWith("?xml") && Regex("encoding\\s*=\\s*['\"](?!utf-8['\"])", RegexOption.IGNORE_CASE).containsMatchIn(s)) throw GuideFailure("xml")
          if (s.startsWith("!")) {
            val literal = "(?:\"[^\"]+\"|'[^']+')"
            val declaration = Regex("!DOCTYPE[\\t\\r\\n ]+tv[\\t\\r\\n ]+(?:SYSTEM[\\t\\r\\n ]+$literal|PUBLIC[\\t\\r\\n ]+$literal[\\t\\r\\n ]+$literal)[\\t\\r\\n ]*>")
            if (rootSeen || external || depth != 0 || !declaration.matches(s)) throw GuideFailure("xml")
            external = true
            declarationRange = (total - token) to total
          }
          if (!markup) {
            rootSeen = true
            if (tag[1].toInt() == 47) depth--
            else if (tag[token - 2].toInt() != 47) { depth++; if (depth == 2) element = token }
            if (depth > GuideBudget.DEPTH) throw GuideFailure("depth")
            if (depth < 0) throw GuideFailure("xml")
          }
          inTag = false
        }
      }
    }
  }
  job.check()
  if (inTag || depth != 0) throw GuideFailure("xml")
  return declarationRange
}

private fun whole(value: String) = Regex("(?<![\\p{L}\\p{N}._~\\-])${Regex.escape(value)}(?![\\p{L}\\p{N}._~\\-])")
private fun unescaped(text: String): String {
  // Only half a surrogate pair changes in a text without escapes.
  if (text.none { it == '%' || it.isSurrogate() }) return text
  val bytes = text.toByteArray(); val out = ByteArrayOutputStream(); var at = 0
  while (at < bytes.size) {
    val high = if (at + 2 < bytes.size) bytes[at + 1].toInt().toChar().digitToIntOrNull(16) else null
    val low = if (at + 2 < bytes.size) bytes[at + 2].toInt().toChar().digitToIntOrNull(16) else null
    if (bytes[at] == 37.toByte() && high != null && low != null) { out.write(high * 16 + low); at += 3 }
    else { out.write(bytes[at].toInt()); at++ }
  }
  return out.toByteArray().toString(Charsets.UTF_8)
}
private fun clipped(text: String, limit: Int) = text.take(text.offsetByCodePoints(0, minOf(limit, text.codePointCount(0, text.length))))
private fun secret(text: String, login: List<String>, uncertain: List<Regex>): Boolean {
  var forms = setOf(text)
  repeat(5) {
    if (forms.any { value -> login.any { value.contains(it) } || uncertain.any { it.containsMatchIn(value) } }) return true
    val next = forms.flatMap { value -> listOf(value, unescaped(value), unescaped(value.replace("+", " "))) }.toSet()
    if (next == forms) return false
    forms = next
  }
  return true
}

fun readXml(file: File, job: GuideJob, login: List<String>, uncertain: List<String>, insert: (String, Long, Long?, String, String?) -> Unit) {
  val declaration = preflight(file, job)
  val passwords = login.drop(1).filter { it.isNotEmpty() }
  val patterns = uncertain.filter { it.isNotEmpty() }.map(::whole)
  val parser = Xml.newPullParser()
  parser.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false)
  parser.setFeature(XmlPullParser.FEATURE_PROCESS_DOCDECL, false)
  val stack = mutableListOf<String>(); val ids = mutableSetOf<String>()
  var rows = 0; var opened = false; var closed = false
  var channel = ""; var start: Long? = null; var stop: Long? = null
  var title: String? = null; var description: String? = null
  val text = StringBuilder()
  try {
    file.inputStream().buffered().use { input ->
      // Strip only the byte range validated in the prolog; preserve comments and CDATA.
      val filtered = object : java.io.InputStream() {
        var position = 0L
        init {
          input.mark(3)
          if (input.read() == 0xEF && input.read() == 0xBB && input.read() == 0xBF) position = 3 else input.reset()
        }
        override fun read(): Int {
          val one = ByteArray(1)
          return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 255
        }
        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
          if (length == 0) return 0
          if (declaration != null && position == declaration.first) {
            while (position < declaration.second) {
              val skipped = input.skip(declaration.second - position)
              if (skipped == 0L) throw GuideFailure("xml")
              position += skipped
            }
          }
          val count = if (declaration != null && position < declaration.first)
            minOf(length.toLong(), declaration.first - position).toInt() else length
          val n = input.read(buffer, offset, count)
          if (n > 0) position += n
          return n
        }
      }
      parser.setInput(filtered.reader(Charsets.UTF_8))
      while (true) {
        job.check()
        when (parser.nextToken()) {
          XmlPullParser.END_DOCUMENT -> break
          XmlPullParser.DOCDECL -> throw GuideFailure("xml")
          XmlPullParser.ENTITY_REF -> {
            if (parser.text == null) throw GuideFailure("xml")
            text.append(parser.text)
          }
          XmlPullParser.START_TAG -> {
            val name = parser.name
            if (stack.isEmpty()) { if (name != "tv" || opened) throw GuideFailure("xml"); opened = true }
            if (name == "programme") {
              if (stack != listOf("tv")) throw GuideFailure("xml")
              if (++rows > GuideBudget.ROWS) throw GuideFailure("rows")
              channel = parser.getAttributeValue(null, "channel") ?: ""
              start = guideTime(parser.getAttributeValue(null, "start")); stop = guideTime(parser.getAttributeValue(null, "stop"))
              title = null; description = null
            }
            val id = if (name == "channel") parser.getAttributeValue(null, "id") else if (name == "programme") channel else null
            if (id != null && id.isNotEmpty() && id.toByteArray().size <= 512) {
              ids.add(id); if (ids.size > GuideBudget.CHANNELS) throw GuideFailure("rows")
            }
            stack.add(name); text.setLength(0)
          }
          XmlPullParser.TEXT, XmlPullParser.CDSECT -> text.append(parser.text)
          XmlPullParser.END_TAG -> {
            if (title == null && stack == TITLE) title = clipped(spaced(text), 300)
            if (description == null && stack == DESC) description = clipped(spaced(text), 2000)
            val s = start; val t = title
            if (parser.name == "programme" && channel.isNotEmpty() && channel.toByteArray().size <= 512 && s != null && !t.isNullOrEmpty() && (stop == null || stop!! - s >= 60000)) {
              if (listOf(channel, t, description ?: "").any { secret(it, passwords, patterns) }) throw GuideFailure("xml")
              insert(channel, s, stop, t, description)
            }
            if (stack == TV) closed = true
            stack.removeAt(stack.lastIndex); text.setLength(0)
          }
        }
        if (text.length > GuideBudget.TOKEN) throw GuideFailure("element")
      }
    }
  } catch (e: GuideFailure) { throw e }
  catch (_: Exception) { throw GuideFailure("xml") }
  if (!opened || !closed) throw GuideFailure("xml")
  if (rows == 0) throw GuideFailure("empty")
}
