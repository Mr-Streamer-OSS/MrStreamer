package app.mrstreamer.player

import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.test.utils.FakeRenderer
import androidx.media3.test.utils.TestExoPlayerBuilder
import androidx.media3.test.utils.robolectric.RobolectricUtil
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** How often an attempt asks for its own address when that fails before it played. */
@UnstableApi
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ListedOwnerTest {
  private val observations = mutableListOf<Observation>()
  private val events = object : PlayerEvents {
    override fun observed(observation: Observation) { observations += observation }
    override fun tracks(attempt: String, tracks: List<Track>) {}
    override fun released(release: Release) {}
  }
  private val packet = javaClass.classLoader!!.getResourceAsStream("media/hls/segment0.m2ts")!!.use { it.readBytes() }
  private val failure get() = observations.lastOrNull { it.phase == Phase.FAILED }?.failure

  /** Plays [path], each request answered with [answer], until [done]. */
  private fun playing(answer: MockResponse, listed: Boolean, path: String = "/live.ts", done: (MockWebServer) -> Boolean) {
    observations.clear()
    val server = MockWebServer()
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest) = answer.clone()
    }
    val player = TestExoPlayerBuilder(RuntimeEnvironment.getApplication())
      .setRenderers(FakeRenderer(C.TRACK_TYPE_VIDEO), FakeRenderer(C.TRACK_TYPE_AUDIO)).build()
    val owner = PlayerOwner(player, events)
    val format = if (path.endsWith("m3u8")) "hls" else "mpegts"
    try {
      owner.admit(Admission("a", server.url(path).toString(), emptyMap(), format, "live", 0, HoldRef.Source("fixture"), listed = listed))
      RobolectricUtil.runMainLooperUntil { done(server) }
    } finally { owner.stopAll(); player.release(); server.shutdown() }
  }

  private val refusals = listOf(401, 403, 404, 410, 458, 503).map { MockResponse().setResponseCode(it) }
  /** An answer whose connection is lost before enough of it came to play. */
  private val cut = MockResponse().setBody(Buffer().write(packet, 0, 188 * 8)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)

  @Test fun aListedAddressThatFailsIsAskedForOnce() {
    for (path in listOf("/live.ts", "/live.m3u8")) for (answer in refusals) playing(answer, true, path) { server ->
      if (failure != null) {
        assertEquals("http", failure?.kind)
        assertEquals("$path ${answer.status}", 1, server.requestCount)
      }
      failure != null
    }
    playing(cut, true) { server ->
      if (failure != null) assertEquals("cut", 1, server.requestCount)
      failure != null
    }
  }

  @Test fun anyOtherAddressIsAskedForAgain() {
    for (answer in refusals) playing(answer, false) { it.requestCount > 1 }
  }
}
