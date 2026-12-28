package app.mrstreamer.guide

import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class GuideIndexDetailTest {
  private val hour = 3600000L
  private val noon = guideTime("20261103120000 +0000")!!

  /** An index of channel `news` with an hour's programme at noon and at 15:00, and `old` at noon only. */
  private fun indexed(work: (GuideIndex) -> Unit) {
    val root = File(RuntimeEnvironment.getApplication().cacheDir, "guide-detail-${java.util.UUID.randomUUID()}")
    root.mkdirs()
    org.robolectric.shadows.ShadowStatFs.registerStats(root.path, 1000000, 1000000, 1000000)
    try {
      val file = File(root, "guide.xml").apply {
        writeText("<tv>" +
          "<programme channel='news' start='20261103120000 +0000' stop='20261103130000 +0000'><title>Noon</title></programme>" +
          "<programme channel='news' start='20261103150000 +0000' stop='20261103160000 +0000'><title>Three</title></programme>" +
          "<programme channel='old' start='20261103120000 +0000' stop='20261103130000 +0000'><title>Old</title></programme>" +
          "</tv>")
      }
      val db = File(root, "guide.db"); val disk = GuideDisk(root); val job = GuideJob("lease")
      GuideIndex(db, job, disk, true).use { it.ingest(file, emptyList(), emptyList(), noon, noon - 24 * hour, noon + 24 * hour) }
      GuideIndex(db, job, disk).use(work)
    } finally { root.deleteRecursively() }
  }
  private fun GuideIndex.detail(ids: List<String>, at: Long, start: Long) = query(ids, at, "detail", 0, 0, start)
  private fun titles(answer: Map<String, Any?>) = (answer["rows"] as List<*>).map { (it as Map<*, *>)["title"] }

  @Test fun namesTheChannelWhoseProgrammeIsGone() = indexed {
    val gone = it.detail(listOf("missing", "news"), noon, noon + 2 * hour)
    assertEquals("news", gone["guideId"]); assertEquals(emptyList<Any>(), gone["rows"])
    val there = it.detail(listOf("missing", "news"), noon, noon + 3 * hour)
    assertEquals("news", there["guideId"]); assertEquals(listOf("Three"), titles(there))
  }
  @Test fun namesNoChannelWithoutUpcomingProgrammes() = indexed {
    for (ids in listOf(listOf("old"), listOf("missing"))) {
      val none = it.detail(ids, noon + 2 * hour, noon + 3 * hour)
      assertNull(none["guideId"]); assertEquals(emptyList<Any>(), none["rows"])
    }
  }
}
