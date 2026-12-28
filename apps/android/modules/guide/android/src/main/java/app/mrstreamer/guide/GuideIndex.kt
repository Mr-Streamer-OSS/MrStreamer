package app.mrstreamer.guide

import android.database.sqlite.SQLiteDatabase
import android.util.LruCache
import java.io.File
import java.text.Normalizer
import java.util.Locale

/** How many programmes a search reads at once. */
private const val PAGE = 512

class GuideIndex(file: File, private val job: GuideJob, private val disk: GuideDisk, create: Boolean = false, databaseBytes: Long = GuideBudget.DATABASE) : AutoCloseable {
  private val db = SQLiteDatabase.openDatabase(file.path, null, if (create) SQLiteDatabase.CREATE_IF_NECESSARY else SQLiteDatabase.OPEN_READONLY)
  init {
    if (create) {
      // Every sort is backed by the primary key. No SQLite scratch file can escape our root.
      db.execSQL("PRAGMA temp_store=MEMORY")
      db.rawQuery("PRAGMA journal_mode=DELETE", null).use { it.moveToFirst() }
      db.execSQL("PRAGMA synchronous=FULL")
      val page = db.rawQuery("PRAGMA page_size", null).use { it.moveToFirst(); it.getLong(0) }
      db.rawQuery("PRAGMA max_page_count=${databaseBytes / page}", null).use { it.moveToFirst() }
      db.execSQL("CREATE TABLE raw(channel TEXT,start INTEGER,stop INTEGER,title TEXT,description TEXT,PRIMARY KEY(channel,start)) WITHOUT ROWID")
    }
  }
  override fun close() = db.close()
  // SQLite may roll a full transaction back itself. Cleanup must preserve the ingest failure.
  private fun transaction(work: () -> Unit) {
    db.beginTransaction()
    var failure: Exception? = null
    try { work(); db.setTransactionSuccessful() }
    catch (e: Exception) { failure = e; throw e }
    finally {
      try { db.endTransaction() }
      catch (e: Exception) { if (failure == null) throw e else failure.addSuppressed(e) }
    }
  }
  fun ingest(file: File, login: List<String>, uncertain: List<String>, now: Long, from: Long, until: Long): Long {
    // Reserve both the capped database and its rollback journal before any SQL growth.
    disk.check(GuideBudget.DATABASE * 2)
    transaction {
      db.compileStatement("INSERT OR IGNORE INTO raw VALUES(?,?,?,?,?)").use { stmt ->
        readXml(file, job, login, uncertain) { channel, start, stop, title, description ->
          job.check(); stmt.clearBindings(); stmt.bindString(1, channel); stmt.bindLong(2, start)
          if (stop != null) stmt.bindLong(3, stop)
          stmt.bindString(4, title); if (description != null) stmt.bindString(5, description)
          try { stmt.executeInsert() }
          catch (_: android.database.sqlite.SQLiteFullException) { throw GuideFailure("body") }
          catch (_: android.database.sqlite.SQLiteException) { throw GuideFailure("disk") }
        }
      }
    }
    job.check(); disk.check(GuideBudget.DATABASE * 2)
    // Stops are set in the table the rows came in: a second one would count against the same ceiling.
    // A missing stop is the next start, an overlap ends there. Rows that are dropped anyway get none:
    // with one, a row can need another page, and many together would pass the ceiling.
    val next = "(SELECT min(start) FROM raw AS later WHERE later.channel=raw.channel AND later.start>raw.start)"
    try {
      transaction {
        db.execSQL("UPDATE raw SET stop=CASE WHEN $next>? AND $next-start>=60000 THEN $next END WHERE start<? AND (stop IS NULL OR stop>$next)", arrayOf(from, until))
        job.check()
        db.execSQL("DELETE FROM raw WHERE stop IS NULL OR stop-start<60000 OR stop<=? OR start>=?", arrayOf(from, until))
      }
    } catch (_: android.database.sqlite.SQLiteFullException) { throw GuideFailure("body") }
    job.check()
    val last = db.rawQuery("SELECT max(stop) FROM raw", null).use { it.moveToFirst(); if (it.isNull(0)) throw GuideFailure("empty"); it.getLong(0) }
    if (last <= now) throw GuideFailure("ended")
    db.execSQL("ALTER TABLE raw RENAME TO programmes")
    db.rawQuery("PRAGMA quick_check", null).use { if (!it.moveToFirst() || it.getString(0) != "ok") throw GuideFailure("disk") }
    disk.check()
    return last
  }
  private fun bounded(value: Map<String, Any?>): Map<String, Any?> {
    if (org.json.JSONObject(value).toString().toByteArray().size > 1024 * 1024) throw GuideFailure("reply")
    job.check(); return value
  }
  fun query(ids: List<String>, at: Long, mode: String, from: Long, until: Long, after: Long): Map<String, Any?> {
    if (ids.size > 128 || ids.any { it.toByteArray().size > 512 } || mode !in listOf("day", "listing", "detail")) throw GuideFailure("reply")
    if (mode == "day" && (until <= from || until - from > 26 * 3600000L)) throw GuideFailure("time")
    val selected = ids.firstOrNull { id ->
      job.check()
      // A detail read picks the channel as a listing does, so a programme gone from a listed channel is told
      // from a channel not listed. One already over still reads after the channel's last programme.
      val condition = when (mode) { "detail" -> "(stop>? OR start=?)"; "day" -> "stop>? AND start<?"; else -> "stop>?" }
      val args = when (mode) { "detail" -> arrayOf(id, at.toString(), after.toString()); "day" -> arrayOf(id, from.toString(), until.toString()); else -> arrayOf(id, at.toString()) }
      db.rawQuery("SELECT 1 FROM programmes WHERE channel=? AND $condition LIMIT 1", args).use { it.moveToFirst() }
    } ?: return mapOf("guideId" to null, "rows" to emptyList<Any>(), "more" to false)
    val condition = when (mode) { "listing" -> "stop>? ORDER BY start LIMIT 2"; "detail" -> "start=? LIMIT 1"; else -> "stop>? AND start<? AND start>? ORDER BY start LIMIT 129" }
    val args = mutableListOf(selected, (if (mode == "listing") at else if (mode == "detail") after else from).toString())
    if (mode == "day") args.addAll(listOf(until.toString(), after.toString()))
    val rows = mutableListOf<Map<String, Any?>>()
    db.rawQuery("SELECT start,stop,title,${if (mode == "day") "NULL" else "description"} FROM programmes WHERE channel=? AND $condition", args.toTypedArray()).use { c ->
      while (c.moveToNext()) { job.check(); rows.add(mapOf("start" to c.getLong(0), "stop" to c.getLong(1), "title" to c.getString(2), "description" to c.getString(3))) }
    }
    return bounded(mapOf("guideId" to selected, "rows" to rows.take(128), "more" to (rows.size > 128)))
  }
  fun current(at: Long): Map<String, Any?> {
    val ids = mutableListOf<String>()
    db.rawQuery("SELECT DISTINCT channel FROM programmes WHERE stop>?", arrayOf(at.toString())).use { c ->
      while (c.moveToNext()) { job.check(); if (ids.size >= GuideBudget.CHANNELS) throw GuideFailure("reply"); ids.add(c.getString(0)) }
    }
    return bounded(mapOf("ids" to ids))
  }
  fun search(ids: List<String>, words: List<String>, at: Long, limit: Int): Map<String, Any?> {
    if (ids.size > 65536 || ids.any { it.toByteArray().size > 512 } || words.isEmpty() || words.size > 160 || words.any { it.isEmpty() || it.toByteArray().size > 32768 } || limit !in 1..50) throw GuideFailure("reply")
    val wanted = ids.toSet(); val needles = words.map(::fold)
    data class Match(val id: String, val start: Long, val stop: Long, val title: String = "")
    val order = compareBy<Match> { if (it.start <= at) 0 else 1 }.thenBy { it.start }.thenBy { it.id }
    val best = mutableListOf<Match>()
    // A guide repeats its titles, most on one channel. The latest are remembered, not all it may hold.
    val matches = object : LruCache<String, Boolean>(4096) {
      override fun create(key: String): Boolean { val folded = fold(key); return needles.all { folded.contains(it) } }
    }
    // One cursor over the whole guide would read it from its first row again for each window it fills.
    // SQLite drops a byte order mark that a bound text begins with, which would page back to rows already read.
    // An x before the channel keeps it, and is cut off in bytes: substr of a text stops at a NUL.
    val after = "(CAST(substr(CAST(? AS BLOB),2) AS TEXT),?)"
    var channel = ""; var start = Long.MIN_VALUE
    do {
      job.check()
      val rows = db.rawQuery("SELECT channel,start,stop,title FROM programmes WHERE (channel,start)>$after AND stop>? ORDER BY channel,start LIMIT $PAGE", arrayOf("x$channel", start.toString(), at.toString())).use { c ->
        while (c.moveToNext()) {
          job.check()
          channel = c.getString(0); start = c.getLong(1)
          if (channel !in wanted) continue
          val match = Match(channel, start, c.getLong(2))
          if (best.size == limit && order.compare(match, best.last()) >= 0) continue
          val title = c.getString(3)
          if (!matches.get(title)) continue
          best.add(match.copy(title = title)); best.sortWith(order)
          if (best.size > limit) best.removeAt(best.lastIndex)
        }
        c.count
      }
    } while (rows == PAGE)
    return bounded(mapOf("rows" to best.map { mapOf("guideId" to it.id, "start" to it.start, "stop" to it.stop, "title" to it.title) }))
  }
}
/** Runs [work] on each code point of a text. */
private inline fun eachPoint(text: String, work: (Int) -> Unit) {
  var at = 0
  while (at < text.length) { val point = text.codePointAt(at); at += Character.charCount(point); work(point) }
}
/** What a pattern's \p{M} matches. */
private fun isMark(point: Int) = when (Character.getType(point).toByte()) {
  Character.NON_SPACING_MARK, Character.ENCLOSING_MARK, Character.COMBINING_SPACING_MARK -> true
  else -> false
}
/** What a pattern's [\p{L}\p{N}] matches; a to z need no look-up. */
private fun isWord(point: Int) = point in 'a'.code..'z'.code || when (Character.getType(point).toByte()) {
  Character.UPPERCASE_LETTER, Character.LOWERCASE_LETTER, Character.TITLECASE_LETTER, Character.MODIFIER_LETTER, Character.OTHER_LETTER,
  Character.DECIMAL_DIGIT_NUMBER, Character.LETTER_NUMBER, Character.OTHER_NUMBER -> true
  else -> false
}
/** Lowercase, accent-free and with punctuation as single spaces, as core's `normalize` folds text.
 * A search folds every title still to come and has two seconds, so no pattern runs here: on Android,
 * compiling them for each title takes longer than that, and compiled once they double a search of
 * titles beyond ASCII. */
private fun fold(value: String): String {
  // Plain ASCII, as most titles are, has no marks or compatibility forms to take apart.
  val bare = if (value.all { it.code < 128 }) value else buildString(value.length) {
    eachPoint(Normalizer.normalize(value, Normalizer.Form.NFKD)) { if (!isMark(it)) appendCodePoint(it) }
  }
  return buildString(bare.length) {
    var parted = false
    eachPoint(bare.lowercase(Locale.ROOT)) {
      if (!isWord(it)) parted = true
      else {
        if (parted && isNotEmpty()) append(' ')
        parted = false; appendCodePoint(it)
      }
    }
  }
}
