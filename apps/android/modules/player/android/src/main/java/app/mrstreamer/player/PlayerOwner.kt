package app.mrstreamer.player

import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.FileDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.hls.playlist.DefaultHlsPlaylistParserFactory
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory
import androidx.media3.exoplayer.source.ClippingMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MergingMediaSource
import androidx.media3.exoplayer.source.SingleSampleMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.ParsingLoadable
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory
import androidx.media3.ui.PlayerView
import androidx.media3.ui.SubtitleView
import java.io.File

/** Where an attempt's media comes from: a saved source's provider, or a file on this phone. */
sealed interface HoldRef {
  data class Source(val sourceId: String) : HoldRef
  data class LocalFile(val path: String) : HoldRef
}

/**
 * One request to play. [attempt] names it in every command and observation, so neither a late
 * command nor a late observation of an attempt that was replaced can act on its successor.
 * [url] and [headers] can hold a login: they are used for the request and never reported back.
 */
data class Admission(
  val attempt: String,
  val url: String,
  val headers: Map<String, String>,
  /** "hls", "mpegts", or "progressive" for a file whose container the reader recognises. */
  val format: String,
  /** "live", "archive", "title" or "file". */
  val mode: String,
  /** Where a title, recording or file starts, in ms; live starts at its live edge. */
  val startMs: Long,
  val hold: HoldRef,
  val title: String = "",
  val preview: Boolean = false,
  /** Trusted catch-up window end, measured from the provider recording start; never a playlist estimate. */
  val archiveDurationMs: Long? = null,
  /** Whether [url] is a first try, from a list loaded before: the app plays the channel anew when it fails. */
  val listed: Boolean = false,
)

/**
 * Media3's own retries, except that [address] is asked for once until it [played]: the app then plays
 * the channel anew, with every retry. The timeouts are as ever, so a slow answer is waited for.
 */
@UnstableApi
private class ListedLoads(private val address: Uri, private val played: () -> Boolean) : DefaultLoadErrorHandlingPolicy() {
  override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long =
    if (!played() && loadErrorInfo.loadEventInfo.dataSpec.uri == address) C.TIME_UNSET
    else super.getRetryDelayMsFor(loadErrorInfo)
}

/** Seals only archive snapshots that actually contain the provider-relative requested end. */
@UnstableApi
private class ArchivePlaylistParsers(private val durationMs: Long) : HlsPlaylistParserFactory {
  private val delegate = DefaultHlsPlaylistParserFactory()
  private fun bounded(parser: ParsingLoadable.Parser<HlsPlaylist>) = ParsingLoadable.Parser<HlsPlaylist> { uri, input ->
    val playlist = parser.parse(uri, input)
    if (playlist is HlsMediaPlaylist && playlist.durationUs / 1000 >= durationMs) playlist.copyWithEndTag() else playlist
  }
  override fun createPlaylistParser() = bounded(delegate.createPlaylistParser())
  override fun createPlaylistParser(master: HlsMultivariantPlaylist, previous: HlsMediaPlaylist?) =
    bounded(delegate.createPlaylistParser(master, previous))
}

enum class Phase { PREPARING, BUFFERING, PLAYING, PAUSED, ENDED, FAILED, STOPPED }

/** Why an attempt failed, without its address: [kind] is what JS shows, [code] Media3's name. */
data class Failure(val kind: String, val code: String, val status: Int? = null)

/** What the player observed of the current attempt. Positions are ms; null when not known. */
data class Observation(
  val attempt: String,
  val phase: Phase,
  val positionMs: Long,
  val durationMs: Long?,
  val bufferedMs: Long,
  val live: Boolean,
  val seekable: Boolean,
  val speed: Float,
  val failure: Failure?,
)

/** A track the media declares, and whether this phone's decoders can play it. */
data class Track(
  /** "<group>:<track>", stable while the attempt plays; pass it back to choose it. */
  val id: String,
  val type: String,
  val codec: String?,
  val language: String?,
  val label: String?,
  val width: Int?,
  val height: Int?,
  val bitrate: Int?,
  val channels: Int?,
  val selected: Boolean,
  val supported: Boolean,
)

/**
 * How an attempt's hold ended. "file-closed": its file is no longer open. "connections-closed":
 * this phone closed every connection it opened; whether the provider has counted them as ended is
 * not observable from here. "unconfirmed": a reader was still open [RELEASE_TIMEOUT_MS] after
 * the attempt ended.
 */
data class Release(val attempt: String, val hold: HoldRef, val outcome: String)

interface PlayerEvents {
  fun outputCommand(attempt: String, command: String, positionMs: Long?) {}
  fun observed(observation: Observation)
  fun tracks(attempt: String, tracks: List<Track>)
  fun media(attempt: String, pip: Boolean) {}
  fun mediaCommand(attempt: String, command: String) {}
  fun released(release: Release)
}

/**
 * The app's one player: a single ExoPlayer that plays one attempt at a time and shows its picture
 * in the newest attached [PlayerView], so Watch and the mini player share it and leaving one for
 * the other never restarts playback. Admitting an attempt replaces the one before; commands name
 * their attempt and are refused (false) for any other. Use it on [Looper.getMainLooper].
 */
@UnstableApi
class PlayerOwner(
  private val player: ExoPlayer,
  var events: PlayerEvents? = null,
) {
  private class Current(val admission: Admission, val hold: Hold) {
    var noRangeTs: NoRangeTs? = null
    var sidecar: ByteArray? = null
    var sidecarLanguage: String = ""
    var pickSidecar = false
    var sidecarDone: ((Boolean) -> Unit)? = null
    var rollbackSidecar: (() -> Unit)? = null
    var audioFormat: androidx.media3.common.Format? = null
    var remote = false
    var remotePosition = 0L
    var outputLease = false
    var outputEnd: (() -> Unit)? = null
    var stopped = false
    /** Read by loads on the playback thread. */
    @Volatile var played = false
    /** Why it failed, until it plays again. */
    var failure: Failure? = null
  }

  private var lastControls: List<Any?>? = null
  private fun notifyChanged() {
    val controls = listOf(attempt, live, nextAvailable, isPlaying, preview)
    if (controls != lastControls) { lastControls = controls; changed?.invoke() }
  }
  var changed: (() -> Unit)? = null
  val automatic: Boolean get() = player.trackSelectionParameters.overrides.values.none { it.type == C.TRACK_TYPE_VIDEO }
  var nextAvailable = false
  val preview: Boolean get() = current?.admission?.preview == true
  val attempt: String? get() = current?.admission?.attempt
  val live: Boolean get() = current?.admission?.mode == "live"
  /** Whether this is a first try that hasn't played: the app may still play the channel anew. */
  val trying: Boolean get() = current?.let { it.admission.listed && !it.played } == true
  val isPlaying: Boolean get() = player.isPlaying
  fun reconcile() { observe(); reportTracks() }
  fun mediaCommand(command: String) { attempt?.let { events?.mediaCommand(it, command) } }
  fun pauseCurrent() { attempt?.let { pause(it) } }
  fun jump(by: Long) { attempt?.let { seek(it, (current?.takeIf { it.remote }?.remotePosition ?: player.currentPosition) + by) } }

  private val main = Handler(player.applicationLooper)
  private var current: Current? = null
  private var subtitleInset = SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION
  private var subtitleSize = 1f
  private val views = ArrayDeque<PlayerView>()
  private val tick = object : Runnable {
    override fun run() {
      observe()
      if (player.isPlaying) main.postDelayed(this, TICK_MS)
    }
  }

  private val extractors =
    DefaultExtractorsFactory()
      .setConstantBitrateSeekingEnabled(true)
      .setTsExtractorFlags(DefaultTsPayloadReaderFactory.FLAG_ALLOW_NON_IDR_KEYFRAMES)

  init {
    player.addListener(
      object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
          if (!ownsCurrentItem()) return
          if (events.contains(Player.EVENT_TRACKS_CHANGED)) {
            val now = current
            if (now?.pickSidecar == true) {
              val group = player.currentTracks.groups.firstOrNull { it.getTrackFormat(0).isSidecar }
              if (group != null) {
                now.pickSidecar = false
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon().clearOverridesOfType(C.TRACK_TYPE_TEXT).setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false).setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, 0)).build()
              }
            }
            current?.audioFormat?.let { wanted ->
              for (group in player.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }) {
                val index = (0 until group.length).firstOrNull { group.getTrackFormat(it).let { candidate -> candidate.id.orEmpty().removePrefix("0:") == wanted.id.orEmpty().removePrefix("0:") && candidate.sampleMimeType == wanted.sampleMimeType && candidate.language == wanted.language } }
                if (index != null) {
                  player.trackSelectionParameters = player.trackSelectionParameters.buildUpon().setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, index)).build()
                  if (group.isTrackSelected(index)) current?.audioFormat = null
                  break
                }
              }
            }
            reportTracks()
          }
          if (events.contains(Player.EVENT_IS_PLAYING_CHANGED)) {
            main.removeCallbacks(tick)
            if (player.isPlaying) {
              current?.played = true
              main.postDelayed(tick, TICK_MS)
            }
            views.lastOrNull()?.keepScreenOn = player.isPlaying
          }
          if (player.playbackState == Player.STATE_READY) current?.audioFormat = null
          if (player.playbackState == Player.STATE_ENDED) {
            val done = current?.sidecarDone
            current?.sidecarDone = null
            current?.rollbackSidecar = null
            current?.pickSidecar = false
            current?.audioFormat = null
            done?.invoke(false)
          }
          if (player.playbackState == Player.STATE_READY && current?.pickSidecar == false && player.currentTracks.groups.any { it.getTrackFormat(0).isSidecar && it.isTrackSelected(0) }) {
            val done = current?.sidecarDone
            current?.sidecarDone = null
            current?.rollbackSidecar = null
            done?.invoke(true)
          }
          if (
            events.containsAny(
              Player.EVENT_PLAYBACK_STATE_CHANGED,
              Player.EVENT_PLAY_WHEN_READY_CHANGED,
              Player.EVENT_POSITION_DISCONTINUITY,
              Player.EVENT_TIMELINE_CHANGED,
              Player.EVENT_PLAYBACK_PARAMETERS_CHANGED,
              Player.EVENT_TRACK_SELECTION_PARAMETERS_CHANGED,
              Player.EVENT_IS_PLAYING_CHANGED,
              Player.EVENT_PLAYBACK_SUPPRESSION_REASON_CHANGED,
            )
          ) observe()
        }

        override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
          if (reason == Player.DISCONTINUITY_REASON_SEEK) mediaCommand("cancel-next")
        }

        override fun onPlayerError(error: PlaybackException) {
          if (!ownsCurrentItem()) return
          current?.rollbackSidecar?.let { rollback ->
            val done = current?.sidecarDone
            current?.sidecarDone = null
            current?.rollbackSidecar = null
            runCatching { rollback() }
            done?.invoke(false)
            return
          }
          if (error.errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW) {
            player.seekToDefaultPosition()
            player.prepare()
            return
          }
          observe(failureOf(error))
        }
      },
    )
  }

  /**
   * Reserves the same hold for one bounded relay. The output owner checks fresh provider
   * accounting before it asks for a provider source's serial relay reader.
   */
  fun reserveOutput(attempt: String, onRetire: () -> Unit = {}): Admission? = synchronized(LocalFiles) {
    val now = current ?: return null
    if (now.admission.attempt != attempt || now.stopped || now.outputLease || now.admission.preview) return null
    if (!now.hold.opened()) return null
    now.outputLease = true
    now.outputEnd = onRetire
    (now.admission.hold as? HoldRef.LocalFile)?.let { LocalFiles.opened(it.path) }
    return now.admission
  }

  fun stopRemoteOutput() {
    // Foreground departure retires networking, not the admitted source needed by Play here.
    current?.takeIf { it.remote }?.let { now ->
      player.stop()
      player.clearMediaItems()
      now.outputEnd?.invoke()
    }
  }

  /** Only receiver PLAYING may detach the local renderer, retaining admission and hold. */
  fun remoteOutput(attempt: String): Boolean {
    val now = current ?: return false
    if (now.admission.attempt != attempt || !now.outputLease || now.stopped) return false
    now.remote = true
    player.stop()
    player.clearMediaItems()
    views.forEach { it.player = null; it.keepScreenOn = true }
    return true
  }

  /** Returns this admitted attempt locally, without resolving or admitting another source. */
  fun localOutput(attempt: String, positionMs: Long): Boolean {
    val now = current ?: return false
    if (now.admission.attempt != attempt || now.stopped) return false
    if (!now.remote) return true
    now.remote = false
    prepare(now.admission.copy(startMs = positionMs), now.hold, now.admission.hold as? HoldRef.LocalFile)
    views.lastOrNull()?.player = player
    player.prepare()
    player.play()
    return true
  }

  /** The relay lease closes only after all native relay readers have demonstrably drained. */
  fun outputReader(attempt: String): (() -> Unit)? {
    val now = current ?: return null
    if (now.admission.attempt != attempt || !now.outputLease) return null
    var closed = false
    return {
      if (!closed) {
        closed = true
        now.outputLease = false
        now.outputEnd = null
        (now.admission.hold as? HoldRef.LocalFile)?.let { LocalFiles.closed(it.path) }
        now.hold.closed()
      }
    }
  }

  /** Plays [admission], replacing what played before; false means a preview was not admitted. */
  fun admit(admission: Admission): Boolean {
    if (admission.preview && !PlayerPip.canPreview()) return false
    val ending = end(notify = false)
    val hold =
      Hold(main) { closed ->
        events?.released(Release(admission.attempt, admission.hold, if (closed) outcomeOf(admission) else "unconfirmed"))
      }
    current = Current(admission, hold)
    player.volume = if (admission.preview) 0f else 1f
    player.setAudioAttributes(player.audioAttributes, !admission.preview)
    notifyChanged()
    val local = admission.hold as? HoldRef.LocalFile
    if (local != null && !File(local.path).isFile) {
      player.stop()
      player.clearMediaItems()
      ending?.let(::letGo)
      observe(Failure("file-missing", "ERROR_CODE_IO_FILE_NOT_FOUND"))
      return true
    }
    try {
      prepare(admission, hold, local)
    } catch (error: RuntimeException) {
      // Nothing of the new attempt plays, and nothing of the old one may linger unreleased.
      current = null
      player.stop()
      player.clearMediaItems()
      ending?.let(::letGo)
      hold.retire()
      notifyChanged()
      throw error
    }
    // Only now that its media is no longer the player's can what the last attempt held settle.
    ending?.let(::letGo)
    nextAvailable = false
    player.setPlaybackSpeed(1f)
    player.trackSelectionParameters =
      player.trackSelectionParameters.buildUpon().clearOverrides().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false).build()
    player.playWhenReady = true
    player.prepare()
    observe()
    return true
  }

  /** Gives the player [admission]'s media, read through [hold]. */
  private fun prepare(admission: Admission, hold: Hold, local: HoldRef.LocalFile?) {
    val http =
      DefaultHttpDataSource.Factory()
        // An http address may move to https; an https one never moves to http, where its login
        // would travel in the clear (core's providerFetch holds the app's other requests to that).
        .setAllowCrossProtocolRedirects(Uri.parse(admission.url).scheme == "http")
        .setConnectTimeoutMs(CONNECT_TIMEOUT_MS)
        .setReadTimeoutMs(READ_TIMEOUT_MS)
        .setDefaultRequestProperties(admission.headers)
    admission.headers.entries.firstOrNull { it.key.equals("User-Agent", ignoreCase = true) }?.let {
      http.setUserAgent(it.value)
    }
    val archiveDuration = admission.archiveDurationMs?.takeIf {
      admission.mode == "archive" && admission.format == "hls" && it > 0 && it <= MAX_ARCHIVE_DURATION_MS
    }
    val item =
      MediaItem.Builder()
        .setUri(if (local != null) Uri.fromFile(File(local.path)) else Uri.parse(admission.url))
        .setMediaId(admission.attempt)
        .setMediaMetadata(androidx.media3.common.MediaMetadata.Builder().setTitle(admission.title).build())
        .setMimeType(
          when (admission.format) {
            "hls" -> MimeTypes.APPLICATION_M3U8
            "mpegts" -> MimeTypes.VIDEO_MP2T
            else -> null
          },
        )
        .build()
    // A file reads only files and a source only its provider's addresses (see [allows]).
    val noRangeTs = if (local == null && admission.format != "hls" && admission.mode != "live") NoRangeTs(http, extractors) else null
    current?.noRangeTs = noRangeTs
    val upstream = if (local != null) FileDataSource.Factory() else noRangeTs?.readers ?: http
    val readers = hold.factory(upstream) { allows(admission, it) }
    val loads = current?.takeIf { admission.listed }?.let { now -> ListedLoads(Uri.parse(admission.url)) { now.played } }
      ?: DefaultLoadErrorHandlingPolicy()
    val source = if (archiveDuration == null) {
      DefaultMediaSourceFactory(readers, noRangeTs?.factory ?: extractors).setLoadErrorHandlingPolicy(loads).createMediaSource(item)
    } else {
      // Only a trusted recording end can seal an unended snapshot. Short snapshots keep loading;
      // neither a repeated snapshot nor a network failure establishes the missing media.
      val hls = HlsMediaSource.Factory(readers).setLoadErrorHandlingPolicy(loads)
        .setPlaylistParserFactory(ArchivePlaylistParsers(archiveDuration)).createMediaSource(item)
      ClippingMediaSource.Builder(hls)
        .setEndPositionUs(archiveDuration * 1000).setAllowDynamicClippingUpdates(true).build()
    }
    val bytes = current?.sidecar
    val combined = if (bytes == null) source else {
      val configuration = MediaItem.SubtitleConfiguration.Builder(Uri.parse("memory:subtitle"))
        .setId(Subtitles.TRACK).setLabel("Downloaded").setLanguage(current?.sidecarLanguage)
        .setMimeType(MimeTypes.TEXT_VTT).setSelectionFlags(C.SELECTION_FLAG_DEFAULT).build()
      val sidecar = SingleSampleMediaSource.Factory(DataSource.Factory { ByteArrayDataSource(bytes) })
        .createMediaSource(configuration, C.TIME_UNSET)
      MergingMediaSource(source, sidecar)
    }
    if (admission.mode == "live") player.setMediaSource(combined) else player.setMediaSource(combined, admission.startMs)
  }

  /** Rebuilds only this owner's media, preserving position and pause; bytes outlive saved-data removal. */
  fun setSidecar(attempt: String, text: String, language: String, offset: Double, speed: Double, completed: ((Boolean) -> Unit)? = null): Boolean {
    val now = current ?: return false
    if (now.admission.attempt != attempt || now.stopped || now.remote || now.admission.mode !in listOf("title", "file")) return false
    val bytes = try { Subtitles.timed(text, offset, speed) } catch (_: Exception) { return false }
    if (now.sidecarDone != null) return false
    if (now.sidecar?.contentEquals(bytes) == true && now.sidecarLanguage == language) {
      val ok = setText(attempt, Subtitles.TRACK)
      if (ok) completed?.invoke(true)
      return ok
    }
    // Only confirmed ignored-Range TS cannot restore a nonzero timestamp after rebuilding.
    if (now.noRangeTs?.confirmedNoRange == true && player.currentPosition != 0L) return false
    val old = now.sidecar
    val oldLanguage = now.sidecarLanguage
    val oldParameters = player.trackSelectionParameters
    val position = player.currentPosition
    val ready = player.playWhenReady
    now.audioFormat = player.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }.firstNotNullOfOrNull { group ->
      (0 until group.length).firstOrNull { group.isTrackSelected(it) }?.let { group.getTrackFormat(it) }
    }
    now.sidecarDone = completed
    now.rollbackSidecar = {
      now.sidecar = old
      now.sidecarLanguage = oldLanguage
      now.pickSidecar = false
      now.audioFormat = null
      prepare(now.admission.copy(startMs = position), now.hold, now.admission.hold as? HoldRef.LocalFile)
      player.trackSelectionParameters = oldParameters
      player.playWhenReady = ready
      player.prepare()
    }
    now.sidecar = bytes
    now.sidecarLanguage = language
    now.pickSidecar = true
    try {
      prepare(now.admission.copy(startMs = position), now.hold, now.admission.hold as? HoldRef.LocalFile)
      player.playWhenReady = ready
      player.prepare()
    } catch (_: RuntimeException) {
      val rollback = now.rollbackSidecar
      now.rollbackSidecar = null
      now.sidecarDone = null
      runCatching { rollback?.invoke() }
      completed?.invoke(false)
    }
    return true
  }

  fun updateRemotePosition(attempt: String, positionMs: Long) {
    current?.takeIf { it.admission.attempt == attempt && it.remote }?.remotePosition = positionMs.coerceAtLeast(0)
  }
  private fun remoteCommand(attempt: String, command: String, positionMs: Long? = null): Boolean {
    val now = current ?: return false
    if (!now.remote || now.stopped || now.admission.attempt != attempt) return false
    if (command == "seek" && live) return false
    events?.outputCommand(attempt, command, positionMs)
    return true
  }
  fun pause(attempt: String) = remoteCommand(attempt, "pause") || command(attempt, ::ownsCurrentItem) { mediaCommand("cancel-next"); player.pause() }

  /** Plays on; Live rejoins its live edge, an ended title starts again, a failed one tries again. */
  fun resume(attempt: String) =
    remoteCommand(attempt, "resume") || command(attempt, ::ownsCurrentItem) {
      if (current?.admission?.mode == "live") player.seekToDefaultPosition()
      else if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
      if (player.playbackState == Player.STATE_IDLE) player.prepare()
      player.play()
    }

  fun seek(attempt: String, positionMs: Long) =
    remoteCommand(attempt, "seek", positionMs) || command(attempt, { ownsCurrentItem() && seekable() }) { mediaCommand("cancel-next"); player.seekTo(positionMs.coerceAtLeast(0)) }

  fun setSpeed(attempt: String, speed: Float) =
    command(attempt, { current?.admission?.mode != "live" && speed in 0.25f..4f }) {
      player.setPlaybackSpeed(speed)
    }

  /** Plays the video track [trackId] from the reported tracks, or chooses by itself again for null. */
  fun setQuality(attempt: String, trackId: String?): Boolean {
    if (!live || tracksOf(player.currentTracks).count { it.type == "video" && it.supported } < 2) return false
    return selectTrack(attempt, C.TRACK_TYPE_VIDEO, trackId)
  }

  fun setAudio(attempt: String, trackId: String) = selectTrack(attempt, C.TRACK_TYPE_AUDIO, trackId)
  fun setText(attempt: String, trackId: String?) = selectTrack(attempt, C.TRACK_TYPE_TEXT, trackId)

  private fun selectTrack(attempt: String, type: Int, trackId: String?): Boolean {
    if (current?.admission?.attempt != attempt) return false
    if (type == C.TRACK_TYPE_TEXT) {
      current?.pickSidecar = false
      if (trackId != Subtitles.TRACK) {
        val done = current?.sidecarDone
        current?.sidecarDone = null
        current?.rollbackSidecar = null
        current?.audioFormat = null
        done?.invoke(false)
      }
    }
    if (trackId == Subtitles.TRACK) {
      val index = player.currentTracks.groups.indexOfFirst { it.getTrackFormat(0).isSidecar }
      return if (index < 0) false else selectTrack(attempt, type, "$index:0")
    }
    if (trackId == null) {
      return command(attempt) {
        player.trackSelectionParameters =
          player.trackSelectionParameters.buildUpon().clearOverridesOfType(type).setTrackTypeDisabled(type, type == C.TRACK_TYPE_TEXT).build()
      }
    }
    val (groupIndex, trackIndex) =
      TRACK_ID.matchEntire(trackId)?.destructured?.let { (group, track) -> group.toInt() to track.toInt() } ?: return false
    val group = player.currentTracks.groups.getOrNull(groupIndex) ?: return false
    val valid = group.type == type && trackIndex in 0 until group.length && group.isTrackSupported(trackIndex)
    return command(attempt, { valid }) {
      player.trackSelectionParameters =
        player.trackSelectionParameters
          .buildUpon()
          .setTrackTypeDisabled(type, false)
          .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, trackIndex))
          .build()
    }
  }

  /** Ends [attempt], reporting where it stopped, and releases what it held. */
  fun stop(attempt: String) =
    command(attempt, remoteStop = true) {
      observe()
      val ending = end()
      player.stop()
      player.clearMediaItems()
      ending?.let(::letGo)
    }

  /** Plays on whatever plays, as a media button asks: nothing when nothing does. */
  fun resumeCurrent() {
    current?.let { resume(it.admission.attempt) }
  }

  /** Ends whatever plays, as when the app's JS goes away. */
  fun stopAll() {
    current?.let { stop(it.admission.attempt) }
  }

  /** Lifts cues by [fraction] of the picture's height, as the timing sheet does while it shows. */
  fun setSubtitleInset(fraction: Float) {
    if (!fraction.isFinite() || fraction !in 0f..0.8f) return
    subtitleInset = fraction
    views.forEach(::styleSubtitles)
  }

  /** Scales cues by [size] of Media3's default text size. */
  fun setSubtitleSize(size: Float) {
    if (!size.isFinite() || size !in 0.5f..2f) return
    subtitleSize = size
    views.forEach(::styleSubtitles)
  }

  private fun styleSubtitles(view: PlayerView) {
    view.subtitleView?.setFractionalTextSize(SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * subtitleSize)
    view.subtitleView?.setBottomPaddingFraction(subtitleInset)
  }

  /** Shows the picture in [view], the newest of those attached. */
  fun attach(view: PlayerView) {
    styleSubtitles(view)
    val previous = views.lastOrNull()
    views.remove(view)
    views.addLast(view)
    if (current?.remote != true) PlayerView.switchTargetView(player, previous, view)
    view.keepScreenOn = player.isPlaying || current?.remote == true
  }

  /** Stops showing the picture in [view]; the newest still attached shows it instead. */
  fun detach(view: PlayerView) {
    val wasShowing = views.lastOrNull() === view
    views.remove(view)
    view.keepScreenOn = false
    if (wasShowing) PlayerView.switchTargetView(player, view, views.lastOrNull())
    else if (view.player === player) view.player = null
    views.lastOrNull()?.keepScreenOn = player.isPlaying || current?.remote == true
  }

  private fun command(attempt: String, allowed: () -> Boolean = { true }, remoteStop: Boolean = false, action: () -> Unit): Boolean {
    val now = current ?: return false
    if (now.admission.attempt != attempt || now.stopped || (now.remote && !remoteStop) || !allowed()) return false
    action()
    return true
  }

  /** Reports the current attempt's last position as stopped, and returns it for [letGo]. */
  private fun end(notify: Boolean = true): Current? {
    val ending = current ?: return null
    if (!ending.stopped) {
      ending.stopped = true
      main.removeCallbacks(tick)
      views.forEach { it.keepScreenOn = false }
      events?.observed(observationOf(ending.admission, Phase.STOPPED, null))
    }
    ending.outputEnd?.invoke()
    ending.outputEnd = null
    ending.sidecarDone?.invoke(false)
    ending.sidecarDone = null
    ending.rollbackSidecar = null
    current = null
    if (notify) notifyChanged()
    return ending
  }

  /**
   * Settles what [ending] held once the player no longer has its media: no reader of it opens
   * after this, and the release is reported when the last open one closes.
   */
  private fun letGo(ending: Current) {
    ending.hold.retire()
    main.postDelayed({ ending.hold.timeOut() }, RELEASE_TIMEOUT_MS)
  }

  /** Live plays at its live edge: going back in a channel is catch-up's, a mode of its own. */
  private fun seekable() = current?.admission?.mode != "live" && player.isCurrentMediaItemSeekable

  private fun ownsCurrentItem(): Boolean {
    val now = current ?: return false
    return !now.stopped && player.currentMediaItem?.mediaId == now.admission.attempt
  }

  private fun observe(failure: Failure? = null) {
    val now = current ?: return
    if (now.stopped || now.remote) return
    if (failure != null) now.failure = failure
    else if (player.playbackState != Player.STATE_IDLE) now.failure = null
    // A live stream has no end: one that ends lost its connection to the provider.
    if (player.playbackState == Player.STATE_ENDED && now.admission.mode == "live") {
      now.failure = Failure("network", "STREAM_ENDED")
    }
    val phase =
      when {
        now.failure != null -> Phase.FAILED
        player.playbackState == Player.STATE_ENDED -> Phase.ENDED
        player.playbackState == Player.STATE_IDLE -> Phase.PREPARING
        player.isPlaying -> Phase.PLAYING
        player.playbackState == Player.STATE_BUFFERING && player.playWhenReady ->
          if (player.duration == C.TIME_UNSET && player.currentPosition == 0L) Phase.PREPARING else Phase.BUFFERING
        else -> Phase.PAUSED
      }
    events?.observed(observationOf(now.admission, phase, now.failure))
    notifyChanged()
  }

  private fun observationOf(admission: Admission, phase: Phase, failure: Failure?): Observation {
    val duration = player.duration.takeIf { it != C.TIME_UNSET && admission.mode != "live" && !player.isCurrentMediaItemDynamic }
    val position = current?.takeIf { it.remote }?.remotePosition ?: player.currentPosition.coerceAtLeast(0)
    return Observation(
      attempt = admission.attempt,
      phase = phase,
      positionMs = if ((phase == Phase.ENDED || player.playbackState == Player.STATE_ENDED) && admission.mode == "archive" && duration != null) position.coerceAtMost(duration) else position,
      durationMs = duration,
      bufferedMs = player.totalBufferedDuration,
      // A recording is never live, whatever its playlist says: Live and catch-up stay apart.
      live = admission.mode == "live",
      seekable = admission.mode != "live" && player.isCurrentMediaItemSeekable,
      speed = player.playbackParameters.speed,
      failure = failure,
    )
  }

  private fun reportTracks() {
    val now = current ?: return
    val tracks = tracksOf(player.currentTracks)
    events?.tracks(now.admission.attempt, tracks)
    val declared = tracks.filter { it.type == "video" || it.type == "audio" }
    // Media that declares picture or sound none of which this phone can play is a failure, not
    // silence: say so instead of showing a black screen.
    if (declared.isNotEmpty() && declared.none { it.supported }) {
      observe(Failure("unsupported", "ERROR_CODE_DECODING_FORMAT_UNSUPPORTED"))
      player.stop()
    }
  }

  private fun outcomeOf(admission: Admission) =
    if (admission.hold is HoldRef.LocalFile) "file-closed" else "connections-closed"

  companion object {
    /** A [Track.id]: "<group>:<track>", nothing else. */
    private val TRACK_ID = Regex("""(\d{1,4}):(\d{1,4})""")
    const val TICK_MS = 1_000L
    const val RELEASE_TIMEOUT_MS = 10_000L
    const val CONNECT_TIMEOUT_MS = 10_000
    const val READ_TIMEOUT_MS = 15_000
    const val MAX_ARCHIVE_DURATION_MS = 9_007_199_254_740_991L

    fun tracksOf(tracks: Tracks): List<Track> =
      tracks.groups.flatMapIndexed { groupIndex, group ->
        val type =
          when (group.type) {
            C.TRACK_TYPE_VIDEO -> "video"
            C.TRACK_TYPE_AUDIO -> "audio"
            C.TRACK_TYPE_TEXT -> "text"
            else -> return@flatMapIndexed emptyList()
          }
        (0 until group.length).map { index ->
          val format: Format = group.getTrackFormat(index)
          Track(
            id = if (format.isSidecar) Subtitles.TRACK else "$groupIndex:$index",
            type = type,
            codec = format.sampleMimeType,
            language = format.language?.takeIf { it != C.LANGUAGE_UNDETERMINED },
            label = format.label,
            width = format.width.takeIf { it != Format.NO_VALUE },
            height = format.height.takeIf { it != Format.NO_VALUE },
            bitrate = format.bitrate.takeIf { it != Format.NO_VALUE },
            channels = format.channelCount.takeIf { it != Format.NO_VALUE },
            selected = group.isTrackSupported(index) && group.isTrackSelected(index),
            supported = group.isTrackSupported(index),
          )
        }
      }

    /**
     * Whether [admission] may read [uri]: a file only files; a source only http and https, and
     * once its address is https, never http, where a login in the address would travel in the
     * clear (as core's providerFetch holds the app's other requests). Every address a playlist
     * names (variants, segments, keys) is checked as it opens; redirects are held to the same by
     * refusing cross-protocol ones from https (see [prepare]).
     */
    fun allows(admission: Admission, uri: Uri): Boolean {
      val scheme = uri.scheme?.lowercase()
      if (admission.hold is HoldRef.LocalFile) return scheme == "file"
      val secure = Uri.parse(admission.url).scheme.equals("https", ignoreCase = true)
      return scheme == "https" || (scheme == "http" && !secure)
    }

    /** [error] as JS reads it. Media3's messages can quote the address, so none is passed on. */
    fun failureOf(error: PlaybackException): Failure {
      val code = error.errorCodeName
      if (generateSequence(error.cause) { it.cause }.any { it is Hold.Refused }) return Failure("cleartext", code)
      val kind =
        when (error.errorCode) {
          PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
          PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
          PlaybackException.ERROR_CODE_TIMEOUT -> "network"
          PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS -> "http"
          PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED -> "cleartext"
          PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND,
          PlaybackException.ERROR_CODE_IO_NO_PERMISSION -> "file-missing"
          PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
          PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
          PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED,
          PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED,
          PlaybackException.ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE -> "format"
          PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
          PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
          PlaybackException.ERROR_CODE_DECODING_FAILED,
          PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
          PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
          PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED -> "decoder"
          else -> "unexpected"
        }
      val status = generateSequence(error.cause) { it.cause }
        .filterIsInstance<HttpDataSource.InvalidResponseCodeException>()
        .firstOrNull()?.responseCode
      return Failure(kind, code, status)
    }
  }
}
