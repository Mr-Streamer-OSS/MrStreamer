package app.mrstreamer.cast

import java.net.*
import java.nio.file.Files

/** Runs the production native relay on loopback with an owned file, never an Android device. */
class CastRelayTest {
  private sealed class Probe {
    data class Refused(val cause: ConnectException) : Probe()
    object Empty : Probe()
    data class Content(val response: String) : Probe()
    data class Failed(val cause: Exception) : Probe()
  }

  private fun probe(path: String, range: String? = null): Probe {
    val url = URL(path)
    val socket = try {
      Socket(url.host, url.port)
    } catch (cause: ConnectException) {
      return Probe.Refused(cause)
    } catch (cause: Exception) {
      return Probe.Failed(cause)
    }
    return try {
      socket.use { s ->
        s.soTimeout = 1500
        s.getOutputStream().write(("GET ${url.path} HTTP/1.1\r\nHost: test\r\n${range?.let { "Range: $it\r\n" } ?: ""}\r\n").toByteArray())
        val body = s.getInputStream().readBytes().toString(Charsets.US_ASCII)
        if (body.isEmpty()) Probe.Empty else Probe.Content(body)
      }
    } catch (cause: Exception) {
      Probe.Failed(cause)
    }
  }

  private fun assertRefused(result: Probe) {
    when (result) {
      is Probe.Refused -> Unit
      Probe.Empty -> error("Revoked capability accepted a connection and returned an empty response")
      is Probe.Content -> error("Revoked capability served content (${result.response.length} bytes)")
      is Probe.Failed -> error("Revoked capability failed without refusing the connection: ${result.cause}")
    }
  }

  @org.junit.Test fun capability() {
    val file = Files.createTempFile("cast-contract", ".mp4").toFile()
    file.writeText("0123ftyp89ab")
    val released = java.util.concurrent.atomic.AtomicInteger(0)
    val relay = Relay(InetAddress.getLoopbackAddress(), file.toURI().toString(), emptyMap(), false, { _, _ -> null }, { released.incrementAndGet() })
    try {
      val response = (probe(relay.address + "0.mp4", "bytes=2-5") as? Probe.Content)?.response
        ?: error("Valid range request did not return content")
      check(response.startsWith("HTTP/1.1 206"))
      check(response.endsWith("23ft")) { "Range bytes were not preserved" }
      check(response.contains("Content-Range: bytes 2-5/12"))
      check(!response.contains(file.path))
      check(probe(relay.address.replace(relay.token, "invalid") + "0.mp4") === Probe.Empty) { "Token was not checked" }
      relay.revoke()
      check(released.get() == 1) { "Reader closure was not reported once" }
      assertRefused(probe(relay.address + "0.mp4"))
      println("PASS opaque token, file ranges and drained revocation")
    } finally { runCatching { relay.revoke() }; file.delete() }
  }

  @org.junit.Test fun redirectsKeepCredentialsOnPhone() {
    val upstream = ServerSocket(0, 4, InetAddress.getLoopbackAddress())
    val seen = java.util.concurrent.CopyOnWriteArrayList<String>()
    val worker = Thread {
      repeat(2) { index -> upstream.accept().use { socket ->
        socket.soTimeout = 2000
        val reader = socket.getInputStream().bufferedReader()
        val request = StringBuilder()
        while (true) { val line = reader.readLine() ?: break; if (line.isEmpty()) break; request.append(line).append('\n') }
        seen.add(request.toString())
        val response = if (index == 0) "HTTP/1.1 302 Found\r\nLocation: http://localhost:${upstream.localPort}/playlist\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        else "HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n#EXTM3U\n"
        socket.getOutputStream().write(response.toByteArray())
      } }
    }.apply { isDaemon = true; start() }
    val relay = Relay(InetAddress.getLoopbackAddress(), "http://127.0.0.1:${upstream.localPort}/private", mapOf("Authorization" to "Bearer fixture", "User-Agent" to "Cast fixture"), true, { _, body -> body }, {})
    try {
      check(relay.read("0")?.second == "#EXTM3U\n")
      worker.join(3000)
      check(seen.size == 2)
      check(seen[0].contains("Authorization: Bearer fixture"))
      check(seen[1].contains("User-Agent: Cast fixture"))
      check(!seen[1].contains("Bearer fixture")) { "Credentials followed cross-origin redirect" }
    } finally { relay.revoke(); upstream.close(); worker.join(3000) }
  }
  @org.junit.Test fun retirementWaitsForReaderCompletion() {
    val arrived = java.util.concurrent.CountDownLatch(1)
    val finish = java.util.concurrent.CountDownLatch(1)
    val drainStarted = java.util.concurrent.CountDownLatch(1)
    val upstream = ServerSocket(0, 2, InetAddress.getLoopbackAddress())
    val worker = Thread {
      upstream.accept().use { socket ->
        val reader = socket.getInputStream().bufferedReader()
        while (!reader.readLine().isNullOrEmpty()) {}
        socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n#EXTM3U\n".toByteArray())
      }
    }.apply { isDaemon = true; start() }
    val drained = java.util.concurrent.atomic.AtomicInteger(0)
    val relay = Relay(InetAddress.getLoopbackAddress(), "http://127.0.0.1:${upstream.localPort}/playlist", emptyMap(), true,
      { _, body -> arrived.countDown(); check(finish.await(3, java.util.concurrent.TimeUnit.SECONDS)); body }, { drained.incrementAndGet() })
    val request = Thread { runCatching { URL(relay.address + "0.m3u8").readText() } }.apply { start() }
    val concurrentStarted = java.util.concurrent.CountDownLatch(1)
    val revokeErrors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
    var retirement: Thread? = null
    var concurrentRetirement: Thread? = null
    try {
      check(arrived.await(3, java.util.concurrent.TimeUnit.SECONDS))
      retirement = Thread { drainStarted.countDown(); runCatching { relay.revoke() }.onFailure { revokeErrors.add(it) } }.apply { start() }
      check(drainStarted.await(3, java.util.concurrent.TimeUnit.SECONDS))
      // Direct preflight cannot enter after retirement, nor may retirement acknowledge this blocked reader.
      val deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(3)
      while (runCatching { relay.route("9", "http://localhost/segment", false) }.isSuccess) { check(System.nanoTime() < deadline); Thread.yield() }
      concurrentRetirement = Thread { concurrentStarted.countDown(); runCatching { relay.revoke() }.onFailure { revokeErrors.add(it) } }.apply { start() }
      check(concurrentStarted.await(3, java.util.concurrent.TimeUnit.SECONDS))
      check(drained.get() == 0)
      check(runCatching { relay.read("0") }.isFailure)
      finish.countDown()
      retirement.join(3000)
      concurrentRetirement.join(3000)
      check(!retirement.isAlive && !concurrentRetirement.isAlive && revokeErrors.isEmpty() && drained.get() == 1)
      assertRefused(probe(relay.address + "0.m3u8"))
    } finally { finish.countDown(); request.join(3000); retirement?.join(3000); concurrentRetirement?.join(3000); relay.revoke(); upstream.close(); worker.join(3000) }
  }

  @org.junit.Test fun livePlaylistsAndMapsSurviveMediaRollover() {
    val upstream = ServerSocket(0, 2, InetAddress.getLoopbackAddress())
    val worker = Thread {
      repeat(2) { upstream.accept().use { socket ->
        val reader = socket.getInputStream().bufferedReader()
        while (!reader.readLine().isNullOrEmpty()) {}
        socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n#EXTM3U\n".toByteArray())
      } }
    }.apply { isDaemon = true; start() }
    val url = "http://127.0.0.1:${upstream.localPort}/playlist"
    val relay = Relay(InetAddress.getLoopbackAddress(), url, emptyMap(), true, { _, body -> body }, {})
    try {
      relay.route("1", url, true)
      relay.route("2", url, false, true)
      for (index in 3..66000) relay.route(index.toString(), url, false)
      check(relay.read("1")?.second == "#EXTM3U\n")
      check(URL(relay.address + "2.mp4").readText() == "#EXTM3U\n")
    } finally { relay.revoke(); upstream.close(); worker.join(3000) }
  }

  @org.junit.Test fun directPreflightRetiresBeforeAnotherReadCanEnter() {
    val accepted = java.util.concurrent.CountDownLatch(1)
    val finish = java.util.concurrent.CountDownLatch(1)
    val upstream = ServerSocket(0, 2, InetAddress.getLoopbackAddress())
    val worker = Thread {
      upstream.accept().use { socket ->
        val input = socket.getInputStream().bufferedReader()
        while (!input.readLine().isNullOrEmpty()) {}
        accepted.countDown()
        finish.await(3, java.util.concurrent.TimeUnit.SECONDS)
      }
    }.apply { isDaemon = true; start() }
    val drained = java.util.concurrent.atomic.AtomicBoolean(false)
    val relay = Relay(InetAddress.getLoopbackAddress(), "http://127.0.0.1:${upstream.localPort}/playlist", emptyMap(), true, { _, body -> body }, { drained.set(true) })
    val read = Thread { runCatching { relay.read("0") } }.apply { start() }
    try {
      check(accepted.await(3, java.util.concurrent.TimeUnit.SECONDS))
      relay.revoke()
      read.join(3000)
      check(!read.isAlive && drained.get())
      check(runCatching { relay.read("0") }.isFailure)
    } finally { finish.countDown(); relay.revoke(); upstream.close(); worker.join(3000); read.join(3000) }
  }

  @org.junit.Test fun aNewRangeReplacesADeferredFileResponse() {
    val file = Files.createTempFile("cast-deferred", ".mp4").toFile()
    file.writeText("0123ftyp89ab")
    java.io.RandomAccessFile(file, "rw").use { it.setLength(16 * 1024 * 1024) }
    val relay = Relay(InetAddress.getLoopbackAddress(), file.toURI().toString(), emptyMap(), false, { _, _ -> null }, {})
    val url = URL(relay.address + "0.mp4")
    val deferred = Socket(url.host, url.port)
    try {
      deferred.soTimeout = 3000
      deferred.getOutputStream().write("GET ${url.path} HTTP/1.1\r\nHost: test\r\n\r\n".toByteArray())
      val input = deferred.getInputStream().bufferedReader()
      check(input.readLine().contains("200"))
      while (!input.readLine().isNullOrEmpty()) {}
      val next = URL(relay.address + "0.mp4").openConnection() as HttpURLConnection
      next.readTimeout = 3000
      next.setRequestProperty("Range", "bytes=2-5")
      try { check(next.responseCode == 206); check(next.inputStream.use { it.readBytes().toString(Charsets.US_ASCII) } == "23ft") }
      finally { next.disconnect() }
    } finally { deferred.close(); relay.revoke(); file.delete() }
  }

  @org.junit.Test fun currentManifestUrisSurviveMixedRollover() {
    val upstream = ServerSocket(0, 4, InetAddress.getLoopbackAddress())
    val worker = Thread {
      repeat(3) { upstream.accept().use { socket ->
        val reader = socket.getInputStream().bufferedReader()
        while (!reader.readLine().isNullOrEmpty()) {}
        socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".toByteArray())
      } }
    }.apply { isDaemon = true; start() }
    val source = "http://127.0.0.1:${upstream.localPort}/segment"
    val manifest = "#EXTM3U\n1000.ts\n68000.ts"
    val relay = Relay(InetAddress.getLoopbackAddress(), source, emptyMap(), true, { _, _ -> manifest }, {})
    try {
      relay.route("1", source, true)
      relay.route("2", source, false, true)
      for (id in 3..66000) relay.route(id.toString(), source, false)
      relay.route("1000", source, false)
      for (id in 66001..68000) relay.route(id.toString(), source, false)
      val returned = URL(relay.address + "0.m3u8").readText()
      check(returned == manifest)
      for (uri in returned.lines().filter { it.isNotEmpty() && !it.startsWith("#") })
        check(URL(relay.address + uri).readText() == "ok") { "Current manifest URI unavailable" }
    } finally { relay.revoke(); upstream.close(); worker.join(3000) }
  }

  @org.junit.Test fun replacingResponseKeepsConcurrentDirectPreflight() {
    val upstream = ServerSocket(0, 4, InetAddress.getLoopbackAddress())
    val oldReady = java.util.concurrent.CountDownLatch(1)
    val preflightReady = java.util.concurrent.CountDownLatch(1)
    val finish = java.util.concurrent.CountDownLatch(1)
    val workers = java.util.concurrent.CopyOnWriteArrayList<Thread>()
    val accept = Thread {
      repeat(3) { index ->
        val socket = upstream.accept()
        workers.add(Thread {
          socket.use {
            val reader = it.getInputStream().bufferedReader()
            val request = reader.readLine()
            while (!reader.readLine().isNullOrEmpty()) {}
            if (request.contains("/playlist")) {
              it.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n".toByteArray())
              it.getOutputStream().flush()
              preflightReady.countDown()
              check(finish.await(15, java.util.concurrent.TimeUnit.SECONDS))
              it.getOutputStream().write("#EXTM3U\n".toByteArray())
            } else if (index == 0) {
              it.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 16777216\r\nConnection: close\r\n\r\n".toByteArray())
              it.getOutputStream().flush()
              oldReady.countDown()
              runCatching { it.getOutputStream().write(ByteArray(16 * 1024 * 1024)) }
            } else it.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".toByteArray())
          }
        }.apply { isDaemon = true; start() })
      }
    }.apply { isDaemon = true; start() }
    val source = "http://127.0.0.1:${upstream.localPort}"
    val relay = Relay(InetAddress.getLoopbackAddress(), "$source/playlist", emptyMap(), true, { _, body -> body }, {})
    relay.route("1", "$source/media", false)
    val url = URL(relay.address + "1.ts")
    val old = Socket(url.host, url.port)
    val result = java.util.concurrent.CompletableFuture<String?>()
    var read: Thread? = null
    try {
      old.getOutputStream().write("GET ${url.path} HTTP/1.1\r\nHost: test\r\n\r\n".toByteArray())
      check(oldReady.await(3, java.util.concurrent.TimeUnit.SECONDS))
      read = Thread { try { result.complete(relay.read("0")?.second) } catch (cause: Exception) { result.completeExceptionally(cause) } }.apply { start() }
      check(preflightReady.await(3, java.util.concurrent.TimeUnit.SECONDS))
      val next = url.openConnection().apply { readTimeout = 10000 }
      check(next.getInputStream().use { it.readBytes().toString(Charsets.US_ASCII) } == "ok")
      finish.countDown()
      check(result.get(3, java.util.concurrent.TimeUnit.SECONDS) == "#EXTM3U\n")
    } finally {
      finish.countDown(); old.close(); relay.revoke(); upstream.close(); read?.join(3000); accept.join(3000); workers.forEach { it.join(3000) }
    }
  }

  @org.junit.Test fun concurrentRevokeDrainsActiveFileReadsAndRefusesUnderContention() {
    val largeFile = Files.createTempFile("cast-active-revoke", ".mp4").toFile()
    val smallFile = Files.createTempFile("cast-contention", ".mp4").toFile()
    largeFile.writeText("0123ftyp89ab")
    java.io.RandomAccessFile(largeFile, "rw").use { it.setLength(16 * 1024 * 1024) }
    smallFile.writeText("0123ftyp89ab")
    val stopLoad = java.util.concurrent.atomic.AtomicBoolean(false)
    val loadSink = java.util.concurrent.atomic.AtomicLong(0)
    val loadThreads = mutableListOf<Thread>()
    var activeRelay: Relay? = null
    var activeSocket: Socket? = null
    val revokers = mutableListOf<Thread>()
    val revokeStart = java.util.concurrent.CountDownLatch(1)
    try {
      // 1. Concurrent close during an active file read drains the reader, fires the callback once and refuses new connections.
      val drained = java.util.concurrent.atomic.AtomicInteger(0)
      val relay = Relay(InetAddress.getLoopbackAddress(), largeFile.toURI().toString(), emptyMap(), false, { _, _ -> null }, { drained.incrementAndGet() })
      activeRelay = relay
      val url = URL(relay.address + "0.mp4")
      val socket = Socket(url.host, url.port)
      activeSocket = socket
      socket.soTimeout = 3000
      socket.getOutputStream().write("GET ${url.path} HTTP/1.1\r\nHost: test\r\n\r\n".toByteArray())
      val input = socket.getInputStream().bufferedReader()
      check(input.readLine().contains("200"))
      while (!input.readLine().isNullOrEmpty()) {}
      val revokeErrors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
      repeat(2) {
        revokers.add(Thread {
          try {
            check(revokeStart.await(3, java.util.concurrent.TimeUnit.SECONDS))
            relay.revoke()
          } catch (cause: Throwable) {
            revokeErrors.add(cause)
          }
        }.apply { start() })
      }
      revokeStart.countDown()
      revokers.forEach { it.join(5000); check(!it.isAlive) { "Concurrent revoke did not finish" } }
      check(revokeErrors.isEmpty()) { "Concurrent revoke failed: ${revokeErrors.first()}" }
      check(drained.get() == 1) { "Drained callback ran ${drained.get()} times" }
      assertRefused(probe(relay.address + "0.mp4"))
      check(runCatching { relay.read("0") }.isFailure) { "Direct read entered after revoke" }
      check(runCatching { relay.route("1", "http://127.0.0.1/segment", false) }.isFailure) { "Route accepted after revoke" }
      var remainingBytes = 0L
      val drainBuffer = ByteArray(8192)
      try {
        while (true) {
          val read = socket.getInputStream().read(drainBuffer)
          if (read < 0) break
          remainingBytes += read
        }
      } catch (_: SocketException) {
        // Peer reset after revoke closed the active reader's socket.
      }
      check(remainingBytes < 16 * 1024 * 1024 - 65536) { "Interrupted active file read delivered the entire file" }
      socket.close()
      activeSocket = null

      // 2. Under CPU contention, post-revoke loopback probes must be refused rather than accepted with an empty response or content.
      val workers = Runtime.getRuntime().availableProcessors().coerceIn(2, 32)
      repeat(workers) { index ->
        loadThreads.add(Thread({
          var acc = System.nanoTime() + index
          while (!stopLoad.get()) acc = acc * 6364136223846793005L + 1442695040888963407L
          loadSink.addAndGet(acc)
        }, "cast-relay-load-$index").apply { isDaemon = true; start() })
      }
      repeat(30) {
        val released = java.util.concurrent.atomic.AtomicInteger(0)
        val candidate = Relay(InetAddress.getLoopbackAddress(), smallFile.toURI().toString(), emptyMap(), false, { _, _ -> null }, { released.incrementAndGet() })
        try {
          val range = (probe(candidate.address + "0.mp4", "bytes=2-5") as? Probe.Content)?.response
            ?: error("Range request did not return content")
          check(range.startsWith("HTTP/1.1 206") && range.endsWith("23ft"))
          check(probe(candidate.address.replace(candidate.token, "invalid") + "0.mp4") === Probe.Empty)
          candidate.revoke()
          check(released.get() == 1) { "Drained callback ran ${released.get()} times" }
          assertRefused(probe(candidate.address + "0.mp4"))
          candidate.revoke()
          check(released.get() == 1) { "Second revoke re-fired drained callback" }
        } finally {
          runCatching { candidate.revoke() }
        }
      }
    } finally {
      revokeStart.countDown()
      stopLoad.set(true)
      loadThreads.forEach { it.join(3000) }
      runCatching { activeSocket?.close() }
      runCatching { activeRelay?.revoke() }
      revokers.forEach { it.join(3000) }
      largeFile.delete()
      smallFile.delete()
    }
  }

}
