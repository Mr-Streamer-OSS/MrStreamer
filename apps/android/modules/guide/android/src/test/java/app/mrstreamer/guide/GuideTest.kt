package app.mrstreamer.guide

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.os.SystemClock
import android.util.AtomicFile
import org.robolectric.RuntimeEnvironment
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.util.zip.GZIPOutputStream

/** A clock that moves on a millisecond at each look, so a test says at which row a search's time is up or its
 * job stops, and a search that never ends runs out of time. */
@Implements(SystemClock::class)
class TickingClock {
  companion object {
    @Volatile var now = 0L
    @Volatile var looked: (Long) -> Unit = {}
    @JvmStatic @Implementation fun elapsedRealtime(): Long { now++; looked(now); return now }
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class GuideTest {
  private fun fixture(work: (File) -> Unit) {
    val context = RuntimeEnvironment.getApplication()
    val root = File(context.cacheDir, "guide-test-${java.util.UUID.randomUUID()}")
    root.mkdirs()
    org.robolectric.shadows.ShadowStatFs.registerStats(root.path, 1000000, 1000000, 1000000)
    try { work(root) } finally { root.deleteRecursively() }
  }
  private fun refused(code: String, work: () -> Unit) {
    try { work(); fail("Expected refusal $code") } catch (e: GuideFailure) { assertEquals(code, e.code) }
  }
  @Test fun invalidProviderHeadersAreHttpFailures() = fixture { root ->
    val owner = GuideOwner(root)
    val lease = owner.attach("source", 1)["lease"] as String
    for ((index, headers) in listOf(mapOf("bad\nname" to "value"), mapOf("X-Guide" to "bad\rvalue")).withIndex()) {
      val job = "invalid-header-$index"
      assertTrue(owner.begin(lease, job))
      val answer = owner.prepare(lease, job, "http://127.0.0.1:1/guide", headers, emptyList(), emptyList(), 0, 0, 86400000).get(20, java.util.concurrent.TimeUnit.SECONDS)
      assertEquals("failed", answer["kind"])
      assertEquals("http", answer["error"])
      owner.cancel(job)
    }
  }
  @Test fun hostileXmlAndBounds() = fixture { root ->
    val file = File(root, "guide.xml"); val job = GuideJob("lease")
    for (xml in listOf("<!DOCTYPE tv [<!ENTITY a 'boom'>]><tv>&a;</tv>")) {
      file.writeText(xml); refused("xml") { readXml(file, job, emptyList(), emptyList()) { _, _, _, _, _ -> fail() } }
    }
    file.writeText("<tv><programme>${"x".repeat(GuideBudget.TOKEN + 1)}</programme></tv>")
    refused("element") { preflight(file, job) }
    file.writeText("<tv>" + "<a>".repeat(17) + "</a>".repeat(17) + "</tv>")
    refused("depth") { preflight(file, job) }
    file.writeText("<tv><programme channel='news' start='20261103120000 +0000'><title>encoded%2Dsecret</title></programme></tv>")
    refused("xml") { readXml(file, job, listOf("", "encoded-secret"), emptyList()) { _, _, _, _, _ -> fail() } }
  }
  @Test fun gzipAndCancellationAreBounded() = fixture { root ->
    val disk = GuideDisk(root); val job = GuideJob("lease")
    val packed = File(root, "packed"); val plain = File(root, "plain")
    packed.outputStream().use { raw -> GZIPOutputStream(raw).use { it.write("<tv/>".toByteArray()) } }
    disk.unpack(packed, plain, job); assertEquals("<tv/>", plain.readText())
    packed.writeBytes(byteArrayOf(31, -117, 0, 0)); refused("gzip") { disk.unpack(packed, plain, job) }
    refused("body") { disk.copy("oversized".byteInputStream(), plain, 3, job) }
    job.cancel(); refused("cancelled") { disk.unpack(packed, plain, job) }
  }
  @Test fun immutableIndexPages() = fixture { root ->
    val job = GuideJob("lease"); val disk = GuideDisk(root); val xml = File(root, "guide.xml")
    val from = guideTime("20261103000000 +0000")!!
    xml.writeText("<tv><!-- valid comment -->" + (0..139).joinToString("") { n ->
      val start = java.time.Instant.ofEpochMilli(from + n * 60000).atOffset(java.time.ZoneOffset.UTC).format(java.time.format.DateTimeFormatter.ofPattern("uuuuMMddHHmmss Z"))
      "<programme channel='news' start='$start'><title>News $n</title><desc>Details</desc></programme>"
    } + "</tv>")
    val db = File(root, "guide.db")
    GuideIndex(db, job, disk, true).use { it.ingest(xml, emptyList(), emptyList(), from, from, from + 86400000) }
    GuideIndex(db, job, disk).use { index ->
      val page = index.query(listOf("news"), from, "day", from, from + 86400000, -1)
      assertEquals(128, (page["rows"] as List<*>).size); assertEquals(true, page["more"])
      val next = index.query(listOf("news"), from, "day", from, from + 86400000, from + 127 * 60000)
      assertEquals(11, (next["rows"] as List<*>).size); assertEquals(false, next["more"])
    }
  }
  private val xml = "<tv><programme channel='BBCOne.uk' start='20261103120000 +0000' stop='20261103130000 +0000'><title>News</title></programme></tv>"
  private fun prepared(owner: GuideOwner, lease: String, job: String, root: File): String {
    // Serve a real local XML file through the public HTTP ingestion path.
    val source = File(root, "fixture.xml").apply { writeText(xml) }
    val server = java.net.ServerSocket(0)
    val thread = Thread {
      server.accept().use { socket ->
        val reader = socket.getInputStream().bufferedReader()
        while (!reader.readLine().isNullOrEmpty()) { }
        val bytes = source.readBytes()
        socket.getOutputStream().apply {
          write("HTTP/1.1 200 OK\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray()); write(bytes); flush()
        }
      }
    }.apply { start() }
    try {
      assertTrue(owner.begin(lease, job))
      val at = guideTime("20261103120000 +0000")!!
      val answer = owner.prepare(lease, job, "http://127.0.0.1:${server.localPort}", emptyMap(), emptyList(), emptyList(), at, at - 86400000, at + 86400000).get(20, java.util.concurrent.TimeUnit.SECONDS)
      assertEquals("ok", answer["kind"])
      return (answer["value"] as Map<*, *>)["id"] as String
    } finally { server.close(); thread.join(2000); source.delete() }
  }
  private fun gzip(bytes: ByteArray) = java.io.ByteArrayOutputStream().also { out -> GZIPOutputStream(out).use { it.write(bytes) } }.toByteArray()
  /** What [owner] makes of one answer of [headers] and [body], after which its server hangs up, and the request it sent. */
  private fun answered(owner: GuideOwner, lease: String, job: String, headers: String, body: ByteArray): Pair<Map<String, Any?>, List<String>> {
    val request = mutableListOf<String>()
    val server = java.net.ServerSocket(0)
    val thread = Thread {
      server.accept().use { socket ->
        val reader = socket.getInputStream().bufferedReader()
        while (true) request.add(reader.readLine()?.ifEmpty { null } ?: break)
        // The app may hang up first, on an answer it refuses.
        try { socket.getOutputStream().apply { write("HTTP/1.1 200 OK\r\n${headers}Connection: close\r\n\r\n".toByteArray()); write(body); flush() } }
        catch (_: java.io.IOException) { }
      }
    }.apply { start() }
    try {
      assertTrue(owner.begin(lease, job))
      val at = guideTime("20261103120000 +0000")!!
      val answer = owner.prepare(lease, job, "http://127.0.0.1:${server.localPort}", emptyMap(), emptyList(), emptyList(), at, at - 86400000, at + 86400000).get(60, java.util.concurrent.TimeUnit.SECONDS)
      return answer to request
    } finally { server.close(); thread.join(5000) }
  }
  @Test fun asksForGzipAndReadsTheSameGuideHoweverItIsSent() = fixture { root ->
    val owner = GuideOwner(root); val lease = owner.attach("source", 1)["lease"] as String
    val at = guideTime("20261103120000 +0000")!!
    val plain = xml.toByteArray(); val packed = gzip(plain); val twice = gzip(packed); val label = "Content-Encoding: gzip\r\n"
    val answers = mapOf(
      "packed to send" to (label + "Content-Length: ${packed.size}\r\n" to packed),
      "packed without a length" to (label to packed),
      "a .gz file" to ("Content-Length: ${packed.size}\r\n" to packed),
      "a .gz file packed again" to (label + "Content-Length: ${twice.size}\r\n" to twice),
      "gzip refused" to ("Content-Length: ${plain.size}\r\n" to plain),
      "plain called gzip" to (label + "Content-Length: ${plain.size}\r\n" to plain),
    )
    for ((name, sent) in answers) {
      val (answer, request) = answered(owner, lease, name, sent.first, sent.second)
      assertEquals(name, "ok", answer["kind"])
      assertEquals(name, listOf("Accept-Encoding: gzip"), request.filter { it.startsWith("Accept-Encoding", true) })
      val id = (answer["value"] as Map<*, *>)["id"] as String
      assertEquals(name, "ok", owner.publish(lease, name, id)["kind"])
      val read = owner.read(lease, id, name) { it.query(listOf("BBCOne.uk"), at, "listing", 0, 0, -1) }.get(5, java.util.concurrent.TimeUnit.SECONDS)
      assertEquals(name, listOf("News"), titles(read["value"] as Map<String, Any?>))
      owner.cancel(name)
    }
  }
  @Test fun cutOffAndOversizedAnswersKeepTheLastGuide() = fixture { root ->
    val owner = GuideOwner(root); val lease = owner.attach("source", 1)["lease"] as String
    val good = prepared(owner, lease, "good", root)
    assertEquals("ok", owner.publish(lease, "good", good)["kind"])
    owner.cancel("good")
    val folder = root.listFiles()!!.single()
    val kept = folder.list()!!.toSet()
    val packed = gzip(xml.toByteArray()); val label = "Content-Encoding: gzip\r\n"
    val tooLong = gzip(ByteArray(GuideBudget.PLAIN.toInt() + 1) { 32 })
    val answers = mapOf(
      "ends early" to Triple(label, packed.copyOf(packed.size / 2), "gzip"),
      "ends before its trailer" to Triple(label, packed.copyOf(packed.size - 8), "gzip"),
      "dropped" to Triple(label + "Content-Length: ${packed.size}\r\n", packed.copyOf(packed.size / 2), "network"),
      "too long to send" to Triple(label + "Content-Length: ${GuideBudget.BODY + 1}\r\n", packed, "body"),
      "too long without saying" to Triple(label, ByteArray(GuideBudget.BODY.toInt() + 1), "body"),
      "unpacks too far" to Triple(label, tooLong, "body"),
      "unpacks too far the second time" to Triple(label, gzip(tooLong), "body"),
    )
    for ((name, sent) in answers) {
      val answer = answered(owner, lease, name, sent.first, sent.second).first
      assertEquals(name, "failed", answer["kind"]); assertEquals(name, sent.third, answer["error"])
      owner.cancel(name)
      assertEquals(name, kept, folder.list()!!.toSet())
    }
    assertEquals(good, (owner.attach("source", 1)["generation"] as Map<*, *>)["id"])
  }
  @Test fun externalHeadersAndBomAreAcceptedWithoutResolvingIdentifiers() = fixture { root ->
    for (header in listOf("<!DOCTYPE tv SYSTEM 'file:///forbidden'>", "<!DOCTYPE tv PUBLIC 'xmltv' 'https://invalid.test/xmltv.dtd'>", "\uFEFF")) {
      val file = File(root, "guide.xml").apply { writeText(header + xml) }
      var count = 0
      readXml(file, GuideJob("lease"), emptyList(), emptyList()) { _, _, _, _, _ -> count++ }
      assertEquals(1, count)
    }
    for (header in listOf("<!DOCTYPE tv [<!ENTITY x 'secret'>]>", "<!DOCTYPE other SYSTEM 'x'>", "<!DOCTYPE tv SYSTEM 'x'><!DOCTYPE tv SYSTEM 'y'>")) {
      val file = File(root, "guide.xml").apply { writeText(header + xml) }
      refused("xml") { readXml(file, GuideJob("lease"), emptyList(), emptyList()) { _, _, _, _, _ -> fail() } }
    }
  }
  @Test fun xmltvDatePrecisionAndOffsetsAreStrict() {
    val expected = guideTime("20261103000000 +0000")
    for (value in listOf("20261103", "2026110300", "202611030000", "20261103000000", "202611030100+0100", "202611030100 +01:00", "202611030000Z")) assertEquals(value, expected, guideTime(value))
    for (value in listOf("20260230", "202611032400", "202611030000 +1260", "202611030")) assertNull(value, guideTime(value))
    for ((value, time) in mapOf(
      "20261103" to "2026-11-03T00:00:00Z", "2026110309" to "2026-11-03T09:00:00Z", "20261103235959 -0530" to "2026-11-04T05:29:59Z",
      "20261103120000\u00A0 \t+0100" to "2026-11-03T11:00:00Z", "20261103120000\u2028\u0085Z" to "2026-11-03T12:00:00Z", "\u00A0\n20261103120000 -23:59\u3000" to "2026-11-04T11:59:00Z",
      "20240229" to "2024-02-29T00:00:00Z", "20000229" to "2000-02-29T00:00:00Z", "19691231235959" to "1969-12-31T23:59:59Z", "19040301" to "1904-03-01T00:00:00Z",
      "00000229" to "0000-02-29T00:00:00Z", "99991231235959 -0100" to "+10000-01-01T00:59:59Z",
    )) assertEquals(value, java.time.Instant.parse(time).toEpochMilli(), guideTime(value))
    for (value in listOf(
      null, "", "2026", "2026110", "20261103120", "202611031200000", "20261103 0100", "20261103 +01", "20261103 +01000", "20261103 +0:100", "20261103 +01::00", "20261103 01:00", "20261103 z", "20261103 UTC", "20261103 ZZ",
      "20261103 +2400", "20261103 +0060", "20261103 +1/00", "20261103 +011/", "20261103120060", "20261103126000", "20261303", "20260003", "20261100", "20261131", "20230229", "19000229", "-20261103", "2026-11-03",
      "٢٠٢٦١١٠٣", "2026110３", "20261103 +01０0", "20261103\u200B+0100", "20261103\u001C+0100", "20261103\u0085",
    )) assertNull(value, guideTime(value))
  }
  /** The titles and descriptions read from [body], or the failure's code. */
  private fun read(root: File, body: String, login: List<String> = emptyList(), uncertain: List<String> = emptyList()): Any {
    val rows = mutableListOf<Pair<String, String?>>()
    val file = File(root, "guide.xml").apply { writeText(body) }
    return try { readXml(file, GuideJob("lease"), login, uncertain) { _, _, _, title, description -> rows.add(title to description) }; rows } catch (e: GuideFailure) { e.code }
  }
  private fun programme(title: String, inner: String = "", channel: String = "news") = "<programme channel='$channel' start='20261103120000'><title>$title</title>$inner</programme>"
  @Test fun titlesAndDescriptionsKeepTheirWordsWithPlainSpaces() = fixture { root ->
    for ((written, shown) in mapOf(
      " a \t\r\n b " to "a b", "a\u00A0\u2028\u3000b" to "a b", "a&#160;&#32;&#x2029;b" to "a b", "&#133;a&#133;" to " a ", "a<![CDATA[  b ]]> <!-- c -->\n<![CDATA[ <c>]]>" to "a b <c>",
      "a\u200Bb" to "a\u200Bb", "é 界\n😀" to "é 界 😀",
    )) assertEquals(written, listOf(shown to shown), read(root, "<tv>${programme(written, "<title>other</title><desc>$written</desc><desc>other</desc><category> c </category>")}</tv>"))
    val long = "😀".repeat(2001)
    assertEquals(listOf("😀".repeat(300) to "😀".repeat(2000)), read(root, "<tv>${programme(long, "<desc>$long</desc>")}</tv>"))
    assertEquals(listOf("News" to ""), read(root, "<tv>${programme("News", "<desc> \n </desc><desc>other</desc>")}${programme(" ", "<title>other</title>")}</tv>"))
  }
  @Test fun loginsAreFoundHoweverTheGuideWritesThem() = fixture { root ->
    val login = listOf("viewer", "se cret/é?1")
    for (hidden in listOf(
      "xse cret/é?1x", "se  cret/&#233;?1", "se+cret/é?1", "se%20cret%2Fé?1", "se%20cret%2f%C3%A9%3f1", "%73e%20cret/%c3%A9?1", "%2573e%2520cret/é?1", "se%252Bcret/é?1", "%25252573e cret/é?1", "s&#101; cret&#x2F;é?1", "se&#x25;20cret/é?1",
      "se cr<!-- c -->et/é<![CDATA[?1]]>", "se cret/é&#xD800;1",
    )) {
      assertEquals(hidden, "xml", read(root, "<tv>${programme(hidden)}</tv>", login))
      assertEquals(hidden, "xml", read(root, "<tv>${programme("News", "<desc>$hidden</desc>")}</tv>", login))
      // A channel is one attribute, and keeps its spaces.
      if ("<" !in hidden && "  " !in hidden) assertEquals(hidden, "xml", read(root, "<tv>${programme("News", channel = hidden)}</tv>", login))
      assertEquals(hidden, "xml", read(root, "<tv>${programme("News", "<desc>${hidden.trim('x')}</desc>")}</tv>", uncertain = login.drop(1)))
    }
    for (shown in listOf("se cret", "SE CRET/É?1", "viewer 100% + 1", "se%2 0cret/é?1")) assertEquals(shown, listOf(shown to null), read(root, "<tv>${programme(shown)}</tv>", login))
    assertEquals(listOf("xse cret/é?1x" to null), read(root, "<tv>${programme("xse cret/é?1x")}</tv>", uncertain = login.drop(1)))
  }
  @Test fun aGuideReadsTheSameWhereverABlockOfItEnds() = fixture { root ->
    /** [text] behind a comment, its byte [cut] the first after 64 KB, with [before] bytes ahead of it all. */
    fun cut(before: Int, text: String, cut: Int, after: String) = "<!--" + "x".repeat(65536 - 7 - before - cut) + "-->" + text + after
    val head = programme("%").substringBefore("%"); val tail = "</title></programme></tv>"
    for ((text, title) in mapOf("<!-- a>b -->" to "", "<![CDATA[<b> ]] ]]>" to "<b> ]]", "界😀" to "界😀", "&#x1F600;" to "😀", "<b a='/>'>c</b>" to "", "<b/>" to ""))
      for (at in 0..text.toByteArray().size) {
        val found = read(root, "<tv>" + cut(4, head + text, head.length + at, tail))
        assertEquals("$text at $at", if (title == "") emptyList<Any>() else listOf(title to null), found)
      }
    for (at in 0..31) {
      assertEquals(listOf("News" to null), read(root, cut(0, "<!DOCTYPE tv SYSTEM 'xmltv.dtd'>", at, "<tv>${programme("News")}</tv>")))
      assertEquals("xml", read(root, cut(0, "<!DOCTYPE tv [<!ENTITY a 'boom'>]>", at, "<tv>${programme("&a;")}</tv>")))
    }
  }
  @Test fun readingStopsWithItsJob() = fixture { root ->
    // Asked every 32 KB, the job stops the reading before the byte after them that is refused.
    val file = File(root, "guide.xml").apply { writeText("<!--" + "x".repeat(33000) + "\u0000") }
    refused("xml") { preflight(file, GuideJob("lease")) }
    refused("cancelled") { preflight(file, GuideJob("lease").apply { cancel() }) }
    refused("time") { preflight(file, GuideJob("lease").apply { deadline = 0 }) }
    file.writeText("<tv>${programme("News").repeat(3)}</tv>")
    val job = GuideJob("lease"); var rows = 0
    refused("cancelled") { readXml(file, job, emptyList(), emptyList()) { _, _, _, _, _ -> rows++; job.cancel() } }
    assertEquals(1, rows)
  }
  @Test fun utf8IdsAndWholeSecrets() = fixture { root ->
    val file = File(root, "guide.xml")
    for (id in listOf("BBCOne.uk", "x".repeat(200), "界".repeat(170))) {
      file.writeText(xml.replace("BBCOne.uk", id)); var count = 0
      readXml(file, GuideJob("lease"), listOf("uk"), listOf("uk")) { channel, _, _, _, _ -> assertEquals(id, channel); count++ }
      assertEquals(1, count)
    }
    file.writeText(xml.replace("News", "admin sport 2026"))
    var accepted = 0
    readXml(file, GuideJob("lease"), listOf("admin"), emptyList()) { _, _, _, _, _ -> accepted++ }
    assertEquals(1, accepted)
    file.writeText(xml.replace("News", "a secret value"))
    refused("xml") { readXml(file, GuideJob("lease"), listOf("name", "secret"), emptyList()) { _, _, _, _, _ -> } }
    file.writeText(xml.replace("News", "%73%65%63%72%65%74%oops"))
    refused("xml") { readXml(file, GuideJob("lease"), listOf("name", "secret"), emptyList()) { _, _, _, _, _ -> fail() } }
  }
  @Test fun pastDayAndLastProgrammeStillRead() = fixture { root ->
    val at = guideTime("20261103120000 +0000")!!
    val file = File(root, "guide.xml").apply { writeText(xml) }
    val db = File(root, "guide.db"); val disk = GuideDisk(root); val job = GuideJob("lease")
    GuideIndex(db, job, disk, true).use { it.ingest(file, emptyList(), emptyList(), at, at - 86400000, at + 86400000) }
    GuideIndex(db, job, disk).use {
      assertEquals(1, (it.query(listOf("BBCOne.uk"), at + 86400000, "day", at, at + 86400000, -1)["rows"] as List<*>).size)
      assertEquals(1, (it.query(listOf("BBCOne.uk"), at + 86400000, "detail", 0, 0, at)["rows"] as List<*>).size)
      assertNull(it.query(listOf("BBCOne.uk"), at + 86400000, "listing", 0, 0, -1)["guideId"])
    }
  }
  /** The index of [rows] (channel, hours from noon, title), an hour each, open for a search as [job]. */
  private fun searched(root: File, job: GuideJob, rows: List<Triple<String, Int, String>>, work: (GuideIndex) -> Unit) {
    val at = guideTime("20261103120000 +0000")!!; val hour = 3600000L; val disk = GuideDisk(root)
    val time = java.time.format.DateTimeFormatter.ofPattern("uuuuMMddHHmmss Z").withZone(java.time.ZoneOffset.UTC)
    val file = File(root, "guide.xml").apply {
      writeText("<tv>" + rows.joinToString("") { (channel, hours, title) ->
        val start = at + hours * hour
        "<programme channel='$channel' start='${time.format(java.time.Instant.ofEpochMilli(start))}' stop='${time.format(java.time.Instant.ofEpochMilli(start + hour))}'><title>$title</title></programme>"
      } + "</tv>")
    }
    val db = File(root, "guide.db")
    GuideIndex(db, GuideJob("lease"), disk, true).use { it.ingest(file, emptyList(), emptyList(), at, at - 86400000, at + 86400000) }
    GuideIndex(db, job, disk).use(work)
  }
  private fun titles(answer: Map<String, Any?>) = (answer["rows"] as List<*>).map { (it as Map<*, *>)["title"] }
  @Test fun searchReadsTitlesWithoutAccentsFormsCaseOrPunctuation() = fixture { root ->
    val at = guideTime("20261103120000 +0000")!!
    val folded = mapOf(
      "THE NEWS at 10" to "the news at 10",
      "(UK): Late--Show!" to "uk late show",
      "Één Crème Brûlée" to "een creme brulee",
      "ﬁlm ２４ Ⅷ" to "film 24 viii",
      "İstanbul'da" to "istanbul da",
      "Новости: Ёлка" to "новости елка",
      "ΟΔΟΣ ΟΝΕΙΡΩΝ" to "οδος ονειρων",
      "أَخْبَار اليوم" to "اخبار اليوم",
      "ニュース「夜」" to "ニュース 夜",
      "한국어 뉴스" to "한국어 뉴스",
      "𝔘𝔫𝔦 𐐀𐐁" to "uni 𐐨𐐩",
      "፲ minutes" to "፲ minutes",
    )
    searched(root, GuideJob("lease"), folded.keys.mapIndexed { n, title -> Triple("ch$n", 0, title) }) { index ->
      val ids = folded.keys.indices.map { "ch$it" }
      for ((title, words) in folded) {
        assertEquals(title, listOf(title), titles(index.search(ids, listOf(words), at, 20)))
        assertEquals(title, listOf(title), titles(index.search(ids, title.split(" "), at, 20)))
      }
      // Punctuation around a searched word adds no space to look for before a title's first word.
      assertEquals(listOf("THE NEWS at 10"), titles(index.search(ids, listOf("(THE)"), at, 20)))
      // Every word has to be there, letters and numbers of any script count, and words stay apart.
      for (words in listOf(listOf("the", "uk"), listOf("𐐨𐐨"), listOf("፳"), listOf("klate")))
        assertEquals("$words", emptyList<Any>(), titles(index.search(ids, words, at, 20)))
    }
  }
  @Test fun searchListsWhatIsOnFirstOfTheChannelsAskedAndStopsWithItsJob() = fixture { root ->
    val at = guideTime("20261103120000 +0000")!!; val job = GuideJob("lease")
    val rows = listOf(
      Triple("a", 3, "News late"), Triple("a", 0, "News on a"), Triple("b", 0, "News on b"), Triple("b", 1, "News next b"),
      Triple("a", 1, "News next a"), Triple("a", -2, "News ended"), Triple("c", 0, "News elsewhere"), Triple("b", 2, "Film"),
    )
    searched(root, job, rows) { index ->
      val all = listOf("News on a", "News on b", "News next a", "News next b", "News late")
      assertEquals(all, titles(index.search(listOf("b", "a"), listOf("news"), at + 1, 20)))
      for (limit in 1..4) assertEquals(all.take(limit), titles(index.search(listOf("b", "a"), listOf("news"), at + 1, limit)))
      job.deadline = 0; refused("time") { index.search(listOf("a"), listOf("news"), at, 20) }
      job.cancel(); refused("cancelled") { index.search(listOf("a"), listOf("news"), at, 20) }
    }
  }
  private val noon = guideTime("20261103120000 +0000")!!
  /** The index of [rows] (channel, minutes from noon, title), a minute each, open for a search as [job]. */
  private fun paged(root: File, rows: List<Triple<String, Int, String>>, job: GuideJob = GuideJob("lease"), work: (GuideIndex) -> Unit) {
    val db = File(root, "paged.db"); db.delete()
    GuideIndex(db, GuideJob("lease"), GuideDisk(root), true).close()
    SQLiteDatabase.openDatabase(db.path, null, SQLiteDatabase.OPEN_READWRITE).use { sql ->
      sql.execSQL("ALTER TABLE raw RENAME TO programmes")
      sql.beginTransaction()
      for ((channel, minutes, title) in rows) {
        val start = noon + minutes * 60000L
        sql.execSQL("INSERT INTO programmes VALUES(?,?,?,?,NULL)", arrayOf<Any>(channel, start, start + 60000, title))
      }
      sql.setTransactionSuccessful(); sql.endTransaction()
    }
    GuideIndex(db, job, GuideDisk(root)).use(work)
  }
  /** What a search lists when it folds and sorts every programme still to come, read at once. */
  private fun scanned(root: File, ids: List<String>, words: List<String>, at: Long, limit: Int): List<Map<String, Any?>> {
    fun fold(text: String) = java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFKD).replace(Regex("\\p{M}+"), "")
      .lowercase(java.util.Locale.ROOT).replace(Regex("[^\\p{L}\\p{N}]+"), " ").trim()
    val found = mutableListOf<Map<String, Any?>>()
    SQLiteDatabase.openDatabase(File(root, "paged.db").path, null, SQLiteDatabase.OPEN_READONLY).use { sql ->
      sql.rawQuery("SELECT channel,start,stop,title FROM programmes WHERE stop>?", arrayOf(at.toString())).use { c ->
        while (c.moveToNext()) if (c.getString(0) in ids && words.all { fold(it) in fold(c.getString(3)) })
          found.add(mapOf("guideId" to c.getString(0), "start" to c.getLong(1), "stop" to c.getLong(2), "title" to c.getString(3)))
      }
    }
    return found.sortedWith(compareBy({ if (it["start"] as Long <= at) 0 else 1 }, { it["start"] as Long }, { it["guideId"] as String })).take(limit)
  }
  @Test @Config(shadows = [TickingClock::class]) fun searchReadsEveryPageOnceWhateverItsLastRowIs() = fixture { root ->
    // A page is 512 rows: a guide that ends a row before, at and after one and two pages, on one channel and on many.
    for (count in listOf(511, 512, 513, 1023, 1024, 1025)) for (channels in listOf(1, 7, count)) {
      val rows = List(count) { n -> Triple("ch%04d".format(n % channels), n / channels, if (n == 0) "First" else "Other") }.sortedWith(compareBy({ it.first }, { it.second }))
      val last = rows.last()
      paged(root, rows.dropLast(1) + last.copy(third = "Last")) { index ->
        val ids = rows.map { it.first }.distinct(); val name = "$count programmes on $channels channels"
        assertEquals(name, listOf("Last"), titles(index.search(ids, listOf("last"), noon, 50)))
        assertEquals(name, listOf("First"), titles(index.search(ids, listOf("first"), noon, 50)))
        assertEquals(name, emptyList<Any>(), titles(index.search(ids, listOf("nowhere"), noon, 50)))
        // Every row counts once: none is skipped or read again where a page ends.
        assertEquals(name, scanned(root, ids, listOf("t"), noon, 50), index.search(ids, listOf("t"), noon, 50)["rows"])
        // Pages full of channels not asked for lead on to the one that is.
        assertEquals(name, scanned(root, listOf(last.first), listOf("last"), noon, 50), index.search(listOf(last.first), listOf("last"), noon, 50)["rows"])
      }
    }
  }
  @Test @Config(shadows = [TickingClock::class]) fun searchPutsAnEarlierProgrammeOfALaterPageFirst() = fixture { root ->
    // The first pages fill the list with matches that all start later than those of the last page.
    val rows = List(1200) { Triple("a", 100 + it, "News") } + List(600) { Triple("b", 50 + it, "News") } + Triple("c", 0, "News now") + Triple("d", 0, "News now") + Triple("d", 60, "News")
    paged(root, rows) { index ->
      val ids = listOf("a", "b", "c", "d")
      for (limit in listOf(1, 2, 3, 14, 50)) {
        val found = index.search(ids, listOf("news"), noon, limit)["rows"] as List<*>
        assertEquals(scanned(root, ids, listOf("news"), noon, limit), found)
        assertEquals("c", (found.first() as Map<*, *>)["guideId"])
      }
    }
  }
  @Test @Config(shadows = [TickingClock::class]) fun searchOrdersOneStartByItsChannelsAsTextNotAsTheFileDoes() = fixture { root ->
    // SQLite reads these the other way round: it compares UTF-8, where a wide letter comes before an emoji.
    val ids = listOf("\uD83D\uDCFA", "\uFF5A")
    paged(root, ids.flatMap { id -> List(700) { Triple(id, it, "News") } }) { index ->
      fun channels(limit: Int) = (index.search(ids, listOf("news"), noon, limit)["rows"] as List<*>).map { (it as Map<*, *>)["guideId"] }
      assertEquals(listOf(ids[0]), channels(1))
      assertEquals(listOf(ids[0], ids[1], ids[0]), channels(3))
      assertEquals(scanned(root, ids, listOf("news"), noon, 50), index.search(ids, listOf("news"), noon, 50)["rows"])
    }
  }
  @Test @Config(shadows = [TickingClock::class]) fun searchAnswersEachWordAnewForTitlesThatRepeat() = fixture { root ->
    // More different titles than a search remembers, twice over, then those of the first channel again.
    val rows = List(4500) { Triple("a", it, "Show $it") } + List(4500) { Triple("b", it, "Show $it") } + List(600) { Triple("c", it, if (it % 2 == 0) "Show 7" else "Film") }
    paged(root, rows) { index ->
      val ids = listOf("a", "b", "c")
      for (words in listOf(listOf("show 7"), listOf("film"), listOf("show", "4499"), listOf("film", "7"), listOf("show 7")))
        for (limit in listOf(3, 50)) assertEquals("$words", scanned(root, ids, words, noon, limit), index.search(ids, words, noon, limit)["rows"])
    }
  }
  @Test @Config(shadows = [TickingClock::class]) fun searchListsWhatOneReadOfTheWholeGuideDoes() = fixture { root ->
    val random = java.util.Random(20261103)
    fun <T> pick(from: List<T>) = from[random.nextInt(from.size)]
    val names = listOf("a", "B", "news.uk", "Één", "\uFF5A", "\uD83D\uDCFA", "界", "a b", "'", "%", "zz")
    val shows = listOf("News", "The News at 10", "NEWS: late", "Film", "Één Crème", "ﬁlm ２４", "Новости", "ニュース「夜」", "...", "Newsnight", "news news")
    repeat(12) { round ->
      val rows = List(1 + random.nextInt(4000)) { Triple(pick(names), random.nextInt(1500) - 300, if (random.nextInt(4) == 0) "${pick(shows)} ${random.nextInt(900)}" else pick(shows)) }.distinctBy { it.first to it.second }
      paged(root, rows) { index ->
        repeat(15) {
          val ids = names.filter { random.nextInt(3) > 0 } + "unlisted"; val words = List(1 + random.nextInt(2)) { pick(listOf("n", "news", "NEWS", "film", "een", "24", "новости", "夜", "...", "1", "nowhere")) }
          val at = noon + (random.nextInt(1500) - 300) * 60000L + pick(listOf(0L, 1L, 30000L)); val limit = 1 + random.nextInt(50)
          assertEquals("Round $round: $words of $ids, $limit from $at", scanned(root, ids, words, at, limit), index.search(ids, words, at, limit)["rows"])
        }
      }
    }
  }
  @Test @Config(shadows = [TickingClock::class]) fun searchPagesPastChannelsThatSqlDoesNotKeepAsBound() = fixture { root ->
    // SQLite drops a byte order mark that a bound text begins with, and ends a text at a NUL in some functions.
    for (name in listOf("&#65279;&#65279;a", "\uFEFF\uFEFF\uFEFFa", "&#65279;&#65279;", "a&#0;b", "a&#0;", "&#0;a", "&#65534;ab", "&#55357;", "a&#56374;", "&#55357;a", "%_'\\")) {
      val at = java.time.Instant.ofEpochMilli(noon); val time = java.time.format.DateTimeFormatter.ofPattern("uuuuMMddHHmmss Z").withZone(java.time.ZoneOffset.UTC)
      fun programme(channel: String, minute: Int, title: String) = "<programme channel=\"$channel\" start='${time.format(at.plusSeconds(minute * 60L))}' stop='${time.format(at.plusSeconds(minute * 60L + 60))}'><title>$title</title></programme>"
      // The last sorts after every other name, so a search has to page past them to reach it.
      val last = "\uDBFF\uDFFD"
      val file = File(root, "guide.xml").apply { writeText("<tv>" + (0..1099).joinToString("") { programme(name, it, "Film") } + programme(last, 5, "News") + "</tv>") }
      val db = File(root, "guide.db"); db.delete()
      GuideIndex(db, GuideJob("lease"), GuideDisk(root), true).use { it.ingest(file, emptyList(), emptyList(), noon, noon - 86400000, noon + 86400000) }
      GuideIndex(db, GuideJob("lease"), GuideDisk(root)).use { index ->
        val named = (index.current(noon)["ids"] as List<*>).map { it as String }
        assertEquals(name, 2, named.size)
        assertEquals(name, listOf("News"), titles(index.search(named, listOf("news"), noon, 20)))
        assertEquals(name, (0..49).map { noon + it * 60000L }, (index.search(named, listOf("film"), noon, 50)["rows"] as List<*>).map { (it as Map<*, *>)["start"] })
      }
    }
  }
  @Test @Config(shadows = [TickingClock::class]) fun searchStopsAtTheCheckItsJobIsCancelledOnInAnyPage() = fixture { root ->
    val job = GuideJob("lease")
    paged(root, List(1300) { Triple(if (it < 900) "a" else "b", it, "Film") }, job) { index ->
      // Each page and each row is one check, which looks at the clock.
      for (check in listOf(1L, 300L, 512L, 513L, 514L, 700L, 1100L)) {
        TickingClock.now = 0; job.cancelled = false; job.deadline = Long.MAX_VALUE
        TickingClock.looked = { if (it == check) job.cancel() }
        try { refused("cancelled") { index.search(listOf("a"), listOf("news"), noon, 20) } } finally { TickingClock.looked = {} }
        // A cancelled job doesn't look at the clock, so none is read after it.
        assertEquals(check, TickingClock.now)
      }
    }
  }
  @Test @Config(shadows = [TickingClock::class]) fun aSearchHasTwoSecondsForAllItsPages() = fixture { root ->
    val owner = GuideOwner(root); val lease = owner.attach("source", 1)["lease"] as String
    val generation = prepared(owner, lease, "first", root)
    assertEquals("ok", owner.publish(lease, "first", generation)["kind"])
    val saved = root.walkTopDown().first { it.name == "$generation.db" }
    // A millisecond for each row: no page takes long, 1,900 rows fit in two seconds and 2,100 don't.
    for ((count, kind) in listOf(1900 to "ok", 2100 to "failed")) {
      paged(root, List(count) { Triple("a", it, "Film") }) {}
      File(root, "paged.db").copyTo(saved, true)
      assertTrue(owner.begin(lease, "search $count"))
      val began = TickingClock.now
      val answer = owner.read(lease, generation, "search $count") { it.search(listOf("a"), listOf("news"), noon, 20) }.get(30, java.util.concurrent.TimeUnit.SECONDS)
      assertEquals("$count programmes", kind, answer["kind"])
      if (kind == "failed") { assertEquals("time", answer["error"]); assertTrue("${TickingClock.now - began}", TickingClock.now - began in 2001..2010) }
      owner.cancel("search $count")
    }
  }
  @Test fun repeatedPublicationsRetireOldDatabasesAndRevocationKeepsLastGood() = fixture { root ->
    val owner = GuideOwner(root); val lease = owner.attach("source", 1)["lease"] as String
    var good = ""
    repeat(4) { n ->
      good = prepared(owner, lease, "ingest$n", root)
      assertEquals("ok", owner.publish(lease, "ingest$n", good)["kind"])
      owner.cancel("ingest$n")
      assertEquals(1, root.walkTopDown().count { it.extension == "db" })
    }
    val candidate = prepared(owner, lease, "revoked", root)
    owner.revoke("source")
    assertEquals("changed", owner.publish(lease, "revoked", candidate)["kind"])
    refused("disk") { owner.attach("source", 2) }
    assertEquals(good, (GuideOwner(root).attach("source", 2)["generation"] as Map<*, *>)["id"])
    val folder = root.listFiles()!!.single { it.isDirectory }
    assertEquals(good, org.json.JSONObject(File(folder, "current.json").readText()).getString("id"))
    owner.cancel("revoked")
  }
  @Test fun prefixRetentionIsSelectiveAndDamagedReceiptsAreIsolated() = fixture { root ->
    val owner = GuideOwner(root)
    owner.attach("xtream:removed", 1); owner.attach("custom:kept", 1); owner.attach("xtream:live", 1)
    owner.restore(listOf("xtream:live"), listOf("custom:"))
    assertEquals(2, root.listFiles()!!.count { it.isDirectory })
    val broken = root.listFiles()!!.first { File(it, "owner").readText() == "custom:kept" }
    File(broken, "current.json").writeText("damaged")
    val restored = GuideOwner(root).restore(listOf("xtream:live", "custom:kept"), emptyList())
    assertEquals(listOf("xtream:live", "custom:kept"), restored.map { it["subscriptionId"] })
    val activation = restored.last()["activation"] as Map<*, *>
    assertNull(activation["generation"]); assertEquals("disk", activation["error"])
    assertEquals("damaged", File(broken, "current.json").readText())
    val recovery = GuideOwner(root)
    val lease = recovery.attach("custom:kept", 2)["lease"] as String
    val candidate = prepared(recovery, lease, "repair", root)
    assertEquals("ok", recovery.publish(lease, "repair", candidate)["kind"])
  }
  @Test fun revokedAndInterruptedGenerationsCannotReplaceLastGood() = fixture { root ->
    val owner = GuideOwner(root)
    owner.attach("source", 1)
    val folder = root.listFiles()!!.single()
    val id = java.util.UUID.randomUUID().toString()
    File(folder, "$id.db").writeText("last good")
    val pointer = AtomicFile(File(folder, "current.json"))
    pointer.startWrite().also { it.write("{\"id\":\"$id\",\"fetchedAt\":1,\"until\":999}".toByteArray()); pointer.finishWrite(it) }
    val interrupted = pointer.startWrite(); interrupted.write("incomplete".toByteArray()); interrupted.close()
    File(folder, "orphan.db").writeText("unpublished")
    val restored = GuideOwner(root).attach("source", 2)
    assertEquals(id, (restored["generation"] as Map<*, *>)["id"])
    assertFalse(File(folder, "orphan.db").exists()); assertEquals("last good", File(folder, "$id.db").readText())
  }
  @Test fun cdataAndCommentsPreserveDoctypeText() = fixture { root ->
    val file = File(root, "guide.xml").apply {
      writeText("<!DOCTYPE tv SYSTEM 'unused'>" + xml.replace("News", "<![CDATA[News <!DOCTYPE literal ]]>"))
    }
    var title = ""
    readXml(file, GuideJob("lease"), emptyList(), emptyList()) { _, _, _, value, _ -> title = value }
    assertEquals("News <!DOCTYPE literal", title)
    file.writeText(xml.replace("News", "<!-- <!DOCTYPE literal -->News"))
    readXml(file, GuideJob("lease"), emptyList(), emptyList()) { _, _, _, value, _ -> title = value }
    assertEquals("News", title)
  }
  @Test fun heldReadersRetainDatabaseUntilCloseAndRefuseStaleAnswers() = fixture { root ->
    val owner = GuideOwner(root); val lease = owner.attach("source", 1)["lease"] as String
    val first = prepared(owner, lease, "first", root)
    assertEquals("ok", owner.publish(lease, "first", first)["kind"])
    val second = prepared(owner, lease, "second", root)
    val entered = java.util.concurrent.CountDownLatch(1)
    val release = java.util.concurrent.CountDownLatch(1)
    assertTrue(owner.begin(lease, "read"))
    val read = owner.read(lease, first, "read") { entered.countDown(); release.await(5, java.util.concurrent.TimeUnit.SECONDS); mapOf("rows" to emptyList<Any>()) }
    try {
      assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
      assertEquals("ok", owner.publish(lease, "second", second)["kind"])
      assertTrue(root.walkTopDown().any { it.name == "$first.db" })
    } finally { release.countDown() }
    assertEquals("changed", read.get(5, java.util.concurrent.TimeUnit.SECONDS)["kind"])
    assertFalse(root.walkTopDown().any { it.name == "$first.db" })
  }
  @Test fun stopsAreSetFromTheNextStartWithinTheWindow() = fixture { root ->
    val at = guideTime("20261103120000 +0000")!!; val minute = 60000L; val disk = GuideDisk(root)
    val time = java.time.format.DateTimeFormatter.ofPattern("uuuuMMddHHmmss Z").withZone(java.time.ZoneOffset.UTC)
    fun programme(channel: String, start: Int, stop: Int?, title: String) = "<programme channel='$channel' start='${time.format(java.time.Instant.ofEpochMilli(at + start * minute))}'" +
      (stop?.let { " stop='${time.format(java.time.Instant.ofEpochMilli(at + it * minute))}'" } ?: "") + "><title>$title</title></programme>"
    val file = File(root, "guide.xml").apply {
      writeText("<tv>" + listOf(
        programme("a", 60, null, "no stop"), programme("a", 0, 90, "overlaps the next"), programme("a", 90, 100, "ends in a gap"),
        programme("a", 120, 180, "first of two"), programme("a", 120, 150, "second of two"), programme("a", 180, null, "last without a stop"),
        programme("b", 0, 30, "other channel"), programme("b", -90, -60, "over before the window"), programme("b", -90 + 60, 10, "began before it"), programme("b", 300, 330, "after it"),
      ).joinToString("") + "</tv>")
    }
    val db = File(root, "guide.db")
    assertEquals(at + 180 * minute, GuideIndex(db, GuideJob("lease"), disk, true).use { it.ingest(file, emptyList(), emptyList(), at, at - 60 * minute, at + 300 * minute) })
    GuideIndex(db, GuideJob("lease"), disk).use { index ->
      fun day(channel: String) = (index.query(listOf(channel), at, "day", at - 600 * minute, at + 600 * minute, 0)["rows"] as List<*>)
        .map { row -> (row as Map<*, *>).let { Triple(((it["start"] as Long) - at) / minute, ((it["stop"] as Long) - at) / minute, it["title"]) } }
      assertEquals(listOf(Triple(0L, 60L, "overlaps the next"), Triple(60L, 90L, "no stop"), Triple(90L, 100L, "ends in a gap"), Triple(120L, 180L, "first of two")), day("a"))
      assertEquals(listOf(Triple(-30L, 0L, "began before it"), Triple(0L, 30L, "other channel")), day("b"))
    }
  }
  @Test fun aGuideNeedsRoomForItsRowsOnceAndIsRefusedAsTooLargeBelowThat() = fixture { root ->
    val at = guideTime("20261103120000 +0000")!!
    val time = java.time.format.DateTimeFormatter.ofPattern("uuuuMMddHHmmss Z").withZone(java.time.ZoneOffset.UTC)
    // Setting the stops these leave out makes every row larger.
    val file = File(root, "guide.xml").apply {
      writeText("<tv>" + (0..400).joinToString("") { n -> "<programme channel='news' start='${time.format(java.time.Instant.ofEpochMilli(at + n * 60000L))}'><title>News $n</title><desc>${"x".repeat(300)}</desc></programme>" } + "</tv>")
    }
    val database = File(root, "small.db"); var pages = 20L; var refused = 0
    while (true) {
      try {
        GuideIndex(database, GuideJob("lease"), GuideDisk(root), true, pages * 4096).use { it.ingest(file, emptyList(), emptyList(), at, at - 86400000, at + 86400000) }
        break
      } catch (e: GuideFailure) { assertEquals("$pages pages", "body", e.code); refused++; pages++; database.delete() }
    }
    assertTrue(refused > 0)
    // 400 rows of about 320 bytes are 32 pages of text. Twice that would be a second copy.
    assertTrue("$pages pages", pages < 60)
    GuideIndex(database, GuideJob("lease"), GuideDisk(root)).use { assertEquals(128, (it.query(listOf("news"), at, "day", at, at + 86400000, -1)["rows"] as List<*>).size) }
  }
  @Test fun programmesOverBeforeTheKeptDaysNeedNoRoomForAStop() = fixture { root ->
    val at = guideTime("20261103120000 +0000")!!; val from = at - 86400000
    val time = java.time.format.DateTimeFormatter.ofPattern("uuuuMMddHHmmss Z").withZone(java.time.ZoneOffset.UTC)
    fun programme(start: Long, title: String) = "<programme channel='c001' start='${time.format(java.time.Instant.ofEpochMilli(start))}'><title>$title</title><desc>${"x".repeat(978)}</desc></programme>"
    // Four such rows fill a page. With a stop, each would spill to a page of its own.
    val file = File(root, "guide.xml").apply { writeText("<tv>" + (600 downTo 1).joinToString("") { programme(from - it * 60000L, "Over") } + (0..2).joinToString("") { programme(at + it * 60000L, "Kept") } + "</tv>") }
    val database = File(root, "small.db")
    GuideIndex(database, GuideJob("lease"), GuideDisk(root), true, 200 * 4096L).use { it.ingest(file, emptyList(), emptyList(), at, from, at + 86400000) }
    GuideIndex(database, GuideJob("lease"), GuideDisk(root)).use { index ->
      // The last one over has the first kept one for its stop, so it stays. The last kept one has no stop at all.
      val rows = (index.query(listOf("c001"), at, "day", from - 3600000, at + 3600000, 0)["rows"] as List<*>).map { row -> (row as Map<*, *>).let { listOf(((it["start"] as Long) - at) / 60000, ((it["stop"] as Long) - at) / 60000, it["title"]) } }
      assertEquals(listOf(listOf(-1441L, 0L, "Over"), listOf(0L, 1L, "Kept"), listOf(1L, 2L, "Kept")), rows)
    }
  }
}
