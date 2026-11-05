package app.mrstreamer.player

import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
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
  // Keep Media3 and Android handler time together while the real HTTP workers run.
  // Auto-advancing either clock alone can skip straight to a retry/stuck deadline.
  private var clock = androidx.media3.test.utils.FakeClock(false)
  private var wallNanos = System.nanoTime()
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

  @Test fun boundedUnendedArchiveEndsSeeksResumesAndReleases() = recording(false)
  @Test fun failedArchiveRetriesUnpausedWithFiniteEnd() = recording(true)

  private fun recording(retry: Boolean) {
    val server = MockWebServer()
    val refused = java.util.concurrent.atomic.AtomicBoolean(false)
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        if (refused.get()) return MockResponse().setResponseCode(403)
        return MockResponse().setBody(Buffer().write(resource(request.path!!.substringAfterLast('/'))))
      }
    }
    val player = TestExoPlayerBuilder(RuntimeEnvironment.getApplication())
      .setClock(clock)
      .setRenderers(FakeRenderer(C.TRACK_TYPE_VIDEO), FakeRenderer(C.TRACK_TYPE_AUDIO)).build()
    val observations = mutableListOf<Observation>()
    val releases = mutableListOf<Release>()
    val owner = PlayerOwner(player, object : PlayerEvents {
      override fun observed(observation: Observation) { observations += observation }
      override fun tracks(attempt: String, tracks: List<Track>) {}
      override fun released(release: Release) { releases += release }
    })
    val admission = Admission("archive", server.url("/event.m3u8").toString(), emptyMap(), "hls", "archive", 1000, HoldRef.Source("fixture"), archiveDurationMs = 3000)
    try {
      if (!retry) {
        owner.admit(admission)
        owner.pause("archive")
        until { player.playbackState == Player.STATE_READY }
        assertEquals(1000L, player.currentPosition)
        assertTrue(observations.last().seekable)
        assertFalse(observations.last().live)
        assertTrue(owner.seek("archive", 2000))
        until { player.currentPosition == 2000L }
        assertTrue(owner.resume("archive"))
        until { observations.last().phase == Phase.ENDED || observations.last().phase == Phase.FAILED }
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
      } else {
        refused.set(true)
        owner.admit(admission.copy(attempt = "retry"))
        until { observations.last().phase == Phase.FAILED }
        assertEquals(403, observations.last().failure?.status)
        refused.set(false)
        owner.admit(admission.copy(attempt = "retried"))
        until { observations.any { it.attempt == "retried" && it.phase == Phase.PLAYING } }
        until { observations.last().phase == Phase.ENDED || observations.last().phase == Phase.FAILED }
        assertEquals(Phase.ENDED, observations.last().phase)
        assertEquals(3000L, observations.last().durationMs)
        assertEquals(3000L, observations.last().positionMs)
        owner.stopAll()
        until { releases.size == 2 }
        assertTrue(releases.all { it.outcome == "connections-closed" })
      }
    } finally { owner.stopAll(); player.release(); server.shutdown() }
  }
  /** A real EVENT grows from one segment to two on the next HTTP refresh. No byte-loop fixture. */
  @Test fun advancingEventStaysLiveAndUnknownArchiveNeverInventsDuration() {
    for ((mode, duration) in listOf("live" to 1000L, "archive" to null, "archive" to 6000L, "archive" to 4000L)) {
      val server = MockWebServer()
      var snapshots = 0
      val advance = java.util.concurrent.atomic.AtomicBoolean(false)
      server.dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
          if (request.path!!.endsWith("m3u8")) {
            snapshots++
            val playlist = String(resource("event.m3u8"))
              .replace("#EXT-X-VERSION:3", "#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:EVENT")
            val body = if (!advance.get()) playlist.substringBefore("#EXTINF:2.000000,\nsegment1") else playlist
            return MockResponse().setBody(body)
          }
          return MockResponse().setBody(Buffer().write(resource(request.path!!.substringAfterLast('/'))))
        }
      }
      clock = androidx.media3.test.utils.FakeClock(false)
      wallNanos = System.nanoTime()
      val player = TestExoPlayerBuilder(RuntimeEnvironment.getApplication())
        .setClock(clock)
        .setRenderers(FakeRenderer(C.TRACK_TYPE_VIDEO), FakeRenderer(C.TRACK_TYPE_AUDIO)).build()
      val observations = mutableListOf<Observation>()
      val releases = mutableListOf<Release>()
      val owner = PlayerOwner(player, object : PlayerEvents {
        override fun observed(observation: Observation) { observations += observation }
        override fun tracks(attempt: String, tracks: List<Track>) {}
        override fun released(release: Release) { releases += release }
      })
      try {
        // Even a supplied bound cannot turn Live into a recording.
        owner.admit(Admission(mode, server.url("/event.m3u8").toString(), emptyMap(), "hls", mode, 0,
          HoldRef.Source("fixture"), archiveDurationMs = duration))
        owner.pause(mode)
        until { player.duration == 2000L }
        assertEquals(2000L, player.duration)
        assertNull(observations.last().durationMs)
        advance.set(true)
        until { player.duration == 4000L }
        assertTrue(snapshots >= 2)
        assertEquals(mode == "live", observations.last().live)
        if (duration == 4000L) {
          until { observations.last().durationMs == 4000L }
          assertEquals(4000L, observations.last().durationMs)
        } else assertNull(observations.last().durationMs)
        assertTrue(observations.none { it.phase == Phase.ENDED || it.failure != null })
        assertEquals(mode != "live", observations.last().seekable)
        until { player.playbackState == Player.STATE_READY }
        owner.resume(mode)
        if (duration == 4000L) {
          until { observations.last().phase == Phase.ENDED || observations.last().phase == Phase.FAILED }
          assertEquals(Phase.ENDED, observations.last().phase)
          assertEquals(4000L, observations.last().positionMs)
        } else {
          until { player.currentPosition >= 3500 || observations.last().phase == Phase.ENDED || observations.last().phase == Phase.FAILED }
          assertTrue(observations.none { it.phase == Phase.ENDED || it.failure != null })
          until { observations.last().phase in listOf(Phase.BUFFERING, Phase.FAILED, Phase.ENDED) }
          assertFalse("Missing archive media cannot establish an end", observations.last().phase == Phase.ENDED)
          assertNull(observations.last().durationMs)
        }
        owner.stopAll()
        until { releases.size == 1 }
        assertEquals("connections-closed", releases.single().outcome)
      } finally { owner.stopAll(); player.release(); server.shutdown() }
    }
  }
}
