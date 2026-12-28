package app.mrstreamer.guide

import android.os.StatFs
import java.io.File
import java.io.InputStream
import java.util.zip.GZIPInputStream

class GuideDisk(val root: File) {
  init { if (!root.exists() && !root.mkdirs()) throw GuideFailure("disk") }
  @Synchronized fun check(growth: Long = 0) {
    val used = root.walkTopDown().filter { it.isFile }.sumOf { it.length() }
    if (used + growth > GuideBudget.DISK || StatFs(root.path).availableBytes - growth < GuideBudget.FREE)
      throw GuideFailure("disk")
  }
  fun copy(input: InputStream, target: File, cap: Long, job: GuideJob) {
    val used = root.walkTopDown().filter { it.isFile && it != target }.sumOf { it.length() }
    target.outputStream().use { out ->
      val buffer = ByteArray(32768)
      var count = 0L
      while (true) {
        job.check()
        val n = input.read(buffer)
        if (n < 0) break
        count += n
        if (count > cap) throw GuideFailure("body")
        if (used + count > GuideBudget.DISK || StatFs(root.path).availableBytes - n < GuideBudget.FREE) throw GuideFailure("disk")
        out.write(buffer, 0, n)
      }
      out.fd.sync()
    }
  }
  /** Whether [file] is gzip shows in its first two bytes, whatever its server calls it. */
  fun packed(file: File) = file.inputStream().use { it.read() == 31 && it.read() == 139 }
  fun unpack(source: File, target: File, job: GuideJob) {
    job.check()
    val packed = packed(source)
    source.inputStream().use { input ->
      if (packed) {
        try { GZIPInputStream(input).use { copy(it, target, GuideBudget.PLAIN, job) } }
        catch (e: GuideFailure) { throw e }
        catch (_: Exception) { throw GuideFailure("gzip") }
      } else copy(input, target, GuideBudget.PLAIN, job)
    }
  }
}
