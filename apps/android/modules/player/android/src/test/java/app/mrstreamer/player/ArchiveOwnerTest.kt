package app.mrstreamer.player

import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.test.utils.FakeClock
import androidx.media3.test.utils.FakeRenderer
import androidx.media3.test.utils.TestExoPlayerBuilder
import androidx.media3.test.utils.robolectric.RobolectricUtil
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@UnstableApi
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ArchiveOwnerTest {
  private val observations = mutableListOf<Observation>()
  private val releases = mutableListOf<Release>()
  private val events = object : PlayerEvents {
    override fun observed(observation: Observation) { observations += observation }
    override fun tracks(attempt: String, tracks: List<Track>) {}
    override fun released(release: Release) { releases += release }
  }
  private lateinit var clock: FakeClock
  private var wallNanos = 0L

  /** A fresh player on a fresh manual clock, with the event lists cleared for it. */
  private fun player(): ExoPlayer {
    clock = FakeClock(false)
    wallNanos = System.nanoTime()
    observations.clear()
    releases.clear()
    return TestExoPlayerBuilder(RuntimeEnvironment.getApplication())
      .setClock(clock)
      .setRenderers(FakeRenderer(C.TRACK_TYPE_VIDEO), FakeRenderer(C.TRACK_TYPE_AUDIO)).build()
  }

  // Keep Media3 and Android handler time together while the real HTTP workers run.
  // Auto-advancing either clock alone can skip straight to a retry/stuck deadline.
  private fun until(condition: () -> Boolean) {
    val deadline = System.nanoTime() + RobolectricUtil.DEFAULT_TIMEOUT_MS * 1_000_000
    val main = org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper())
    while (!condition()) {
      if (System.nanoTime() >= deadline) throw java.util.concurrent.TimeoutException()
      val elapsed = (System.nanoTime() - wallNanos) / 1_000_000
      if (elapsed > 0) {
        clock.advanceTime(elapsed)
        main.idleFor(java.time.Duration.ofMillis(elapsed))
        wallNanos += elapsed * 1_000_000
      } else main.idle()
    }
  }

  private fun resource(name: String) = javaClass.classLoader!!.getResourceAsStream("media/hls/$name")!!.use { it.readBytes() }
  private fun segment(request: RecordedRequest) = MockResponse().setBody(Buffer().write(resource(request.path!!.substringAfterLast('/'))))
  private fun server(respond: (RecordedRequest) -> MockResponse) = MockWebServer().apply {
    dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest) = respond(request)
    }
  }
  private fun ended() = until { observations.last().phase == Phase.ENDED || observations.last().phase == Phase.FAILED }

  /** The fixed event.m3u8 snapshot has no ENDLIST; only the trusted 3 s bound may end it. */
  private fun archive(server: MockWebServer, attempt: String) =
    Admission(attempt, server.url("/event.m3u8").toString(), emptyMap(), "hls", "archive", 1000, HoldRef.Source("fixture"), archiveDurationMs = 3000)

  @Test fun boundedUnendedArchiveEndsSeeksResumesAndReleases() {
    val server = server(::segment)
    val player = player()
    val owner = PlayerOwner(player, events)
    try {
      owner.admit(archive(server, "archive"))
      owner.pause("archive")
      until { player.playbackState == Player.STATE_READY }
      assertEquals(1000L, player.currentPosition)
      assertTrue(observations.last().seekable)
      assertFalse(observations.last().live)
      assertTrue(owner.seek("archive", 2000))
      until { player.currentPosition == 2000L }
      assertTrue(owner.resume("archive"))
      ended()
      assertEquals(Phase.ENDED, observations.last().phase)
      assertEquals(3000L, observations.last().durationMs)
      assertEquals(3000L, observations.last().positionMs)
      assertTrue(observations.none { it.failure != null })
      assertTrue(owner.resume("archive"))
      owner.pause("archive")
      until { player.playbackState == Player.STATE_READY }
      assertEquals(0L, player.currentPosition)
      owner.stopAll()
      until { releases.size == 1 }
      assertEquals("connections-closed", releases.single().outcome)
    } finally { owner.stopAll(); player.release(); server.shutdown() }
  }

  @Test fun failedArchiveRetriesUnpausedWithFiniteEnd() {
    val refused = java.util.concurrent.atomic.AtomicBoolean(true)
    val server = server { if (refused.get()) MockResponse().setResponseCode(403) else segment(it) }
    val player = player()
    val owner = PlayerOwner(player, events)
    try {
      owner.admit(archive(server, "retry"))
      until { observations.last().phase == Phase.FAILED }
      assertEquals(403, observations.last().failure?.status)
      refused.set(false)
      owner.admit(archive(server, "retried"))
      until { observations.any { it.attempt == "retried" && it.phase == Phase.PLAYING } }
      ended()
      assertEquals(Phase.ENDED, observations.last().phase)
      assertEquals(3000L, observations.last().durationMs)
      assertEquals(3000L, observations.last().positionMs)
      owner.stopAll()
      until { releases.size == 2 }
      assertTrue(releases.all { it.outcome == "connections-closed" })
    } finally { owner.stopAll(); player.release(); server.shutdown() }
  }

  /** A real EVENT grows from one segment to two on the next HTTP refresh. No byte-loop fixture. */
  @Test fun advancingEventStaysLiveAndUnknownArchiveNeverInventsDuration() {
    for ((mode, duration) in listOf("live" to 1000L, "archive" to null, "archive" to 6000L, "archive" to 4000L)) {
      val row = "$mode/$duration"
      var snapshots = 0
      val advance = java.util.concurrent.atomic.AtomicBoolean(false)
      val server = server { request ->
        if (!request.path!!.endsWith("m3u8")) return@server segment(request)
        snapshots++
        val playlist = String(resource("event.m3u8"))
          .replace("#EXT-X-VERSION:3", "#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:EVENT")
        MockResponse().setBody(if (!advance.get()) playlist.substringBefore("#EXTINF:2.000000,\nsegment1") else playlist)
      }
      val player = player()
      val owner = PlayerOwner(player, events)
      try {
        // Even a supplied bound cannot turn Live into a recording.
        owner.admit(Admission(mode, server.url("/event.m3u8").toString(), emptyMap(), "hls", mode, 0,
          HoldRef.Source("fixture"), archiveDurationMs = duration))
        owner.pause(mode)
        until { player.duration == 2000L }
        assertEquals(row, 2000L, player.duration)
        assertNull(row, observations.last().durationMs)
        advance.set(true)
        until { player.duration == 4000L }
        assertTrue(row, snapshots >= 2)
        assertEquals(row, mode == "live", observations.last().live)
        if (duration == 4000L) {
          until { observations.last().durationMs == 4000L }
          assertEquals(row, 4000L, observations.last().durationMs)
        } else assertNull(row, observations.last().durationMs)
        assertTrue(row, observations.none { it.phase == Phase.ENDED || it.failure != null })
        assertEquals(row, mode != "live", observations.last().seekable)
        until { player.playbackState == Player.STATE_READY }
        owner.resume(mode)
        if (duration == 4000L) {
          ended()
          assertEquals(row, Phase.ENDED, observations.last().phase)
          assertEquals(row, 4000L, observations.last().positionMs)
        } else {
          until { player.currentPosition >= 3500 || observations.last().phase == Phase.ENDED || observations.last().phase == Phase.FAILED }
          assertTrue(row, observations.none { it.phase == Phase.ENDED || it.failure != null })
          until { observations.last().phase in listOf(Phase.BUFFERING, Phase.FAILED, Phase.ENDED) }
          assertFalse("$row: Missing archive media cannot establish an end", observations.last().phase == Phase.ENDED)
          assertNull(row, observations.last().durationMs)
        }
        owner.stopAll()
        until { releases.size == 1 }
        assertEquals(row, "connections-closed", releases.single().outcome)
      } finally { owner.stopAll(); player.release(); server.shutdown() }
    }
  }
}
