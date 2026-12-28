package app.mrstreamer.transfers

import android.content.Context
import android.util.AtomicFile
import androidx.work.Configuration
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.WorkManagerTestInitHelper
import app.mrstreamer.credentials.Credentials
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import org.robolectric.util.reflector.Direct
import org.robolectric.util.reflector.ForType
import org.robolectric.util.reflector.Reflector.reflector
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Counts what reaches the disk, then lets the real file do it. Each finished write is one fsync. */
@Implements(AtomicFile::class)
class CountedFileShadow {
  @RealObject private lateinit var file: AtomicFile
  private val real get() = reflector(Real::class.java, file)

  @Implementation fun openRead(): FileInputStream { reads++; return real.openRead() }
  @Implementation fun finishWrite(stream: FileOutputStream?) { saves++; real.finishWrite(stream) }

  @ForType(AtomicFile::class)
  interface Real {
    @Direct fun openRead(): FileInputStream
    @Direct fun finishWrite(stream: FileOutputStream?)
  }

  companion object { var reads = 0; var saves = 0 }
}

/** The Keystore boundary, answered from memory and counted. */
@Implements(value = Credentials::class, isInAndroidSdk = false)
class CountedCredentialShadow {
  companion object {
    var authority: String? = null
    var reads = 0
    @Implementation @JvmStatic fun read(context: Context, id: String): String? { reads++; return authority }
  }
}

@Implements(value = Transfers::class, isInAndroidSdk = false)
class CountedBindingShadow {
  companion object {
    var fingerprints = 0
    @Implementation @JvmStatic fun fingerprint(secret: String): String { fingerprints++; return "binding of $secret" }
  }
}

/** What each public call costs in ledger reads, fsynced saves, Keystore calls and scheduled jobs. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], shadows = [CountedFileShadow::class, CountedCredentialShadow::class, CountedBindingShadow::class],
  instrumentedPackages = ["app.mrstreamer.credentials", "app.mrstreamer.transfers"])
class TransferLedgerCostTest {
  private data class Cost(val reads: Int, val saves: Int, val credentials: Int, val fingerprints: Int)

  private val context: Context get() = RuntimeEnvironment.getApplication()
  private val ledger get() = Ledger(context)
  private val file get() = File(ledger.root, "ledger.json")
  private val manager get() = WorkManager.getInstance(context)
  private val executor = Executors.newSingleThreadExecutor()

  @Before fun prepare() {
    Transfers.clearAuthority()
    CountedCredentialShadow.authority = "login"
    ledger.root.deleteRecursively()
    SchedulingProbe.entered = CountDownLatch(1)
    SchedulingProbe.release = CountDownLatch(1)
    WorkManagerTestInitHelper.initializeTestWorkManager(context,
      Configuration.Builder().setExecutor(executor).build())
  }

  @After fun cleanup() {
    SchedulingProbe.release.countDown()
    manager.cancelAllWork().result.get()
    executor.shutdownNow()
    executor.awaitTermination(5, TimeUnit.SECONDS)
    SchedulingProbe.entered = CountDownLatch(0)
    SchedulingProbe.release = CountDownLatch(0)
    Transfers.clearAuthority()
    CountedCredentialShadow.authority = null
    ledger.save(emptyList())
    ledger.root.deleteRecursively()
  }

  private fun cost(operation: () -> Unit): Cost {
    CountedFileShadow.reads = 0; CountedFileShadow.saves = 0
    CountedCredentialShadow.reads = 0; CountedBindingShadow.fingerprints = 0
    operation()
    return Cost(CountedFileShadow.reads, CountedFileShadow.saves, CountedCredentialShadow.reads, CountedBindingShadow.fingerprints)
  }

  private fun jobs() = manager.getWorkInfosForUniqueWork("downloads").get().filter { !it.state.isFinished }

  private fun request(media: String = "one", source: String = "source") = JSONObject().put("sourceId", source).put("kind", "episode")
    .put("mediaId", media).put("container", "mp4").put("title", "Series")
    .put("key", JSONArray(listOf(source, "episode", media, "mp4")).toString())

  private fun row(state: String, media: String = "one", source: String = "source") = request(media, source)
    .put("id", UUID.randomUUID().toString()).put("state", state).put("total", 8).put("bytes", 8)
    .put("attempt", "old").put("binding", "binding of login").put("reason", "")

  private fun saved(vararg rows: JSONObject) {
    ledger.save(rows.toList())
    for (row in rows) if (row.getString("state") == "complete") ledger.media(row.getString("id")).writeBytes(ByteArray(8))
  }

  private fun review(vararg requests: JSONObject) =
    JSONObject(Transfers.review(context, JSONArray(requests.toList()).toString())).getString("token")

  private fun observed(condition: () -> Boolean) {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!condition()) {
      check(System.nanoTime() < deadline) { "Expected WorkManager transition did not occur" }
      Thread.yield()
    }
  }

  private fun running(): UUID {
    val worker = OneTimeWorkRequestBuilder<SchedulingProbe>()
      .setBackoffCriteria(androidx.work.BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
    manager.enqueueUniqueWork("downloads", ExistingWorkPolicy.REPLACE, worker).result.get()
    assertTrue(SchedulingProbe.entered.await(5, TimeUnit.SECONDS))
    return worker.id
  }

  @Test fun holdingASourceWithNothingToDownloadNeitherSavesNorSchedules() {
    for (rows in listOf(emptyList(), listOf(row("complete"), row("paused", "two"), row("failed", "three")))) {
      saved(*rows.toTypedArray())
      for (blocked in listOf(true, false)) {
        assertEquals("blocked=$blocked with ${rows.size} rows", 0, cost { Transfers.block(context, "source", blocked) }.saves)
        assertEquals(blocked, Transfers.isBlocked("source"))
        assertTrue("blocked=$blocked with ${rows.size} rows", jobs().isEmpty())
      }
    }
  }

  @Test fun holdingASourceStillRefusesAnUnreadableLedger() {
    file.writeText("broken")
    for (blocked in listOf(true, false)) {
      assertThrows(Exception::class.java) { Transfers.block(context, "source", blocked) }
      assertEquals("broken", file.readText())
    }
  }

  @Test fun releasingASourceSchedulesItsQueuedRowWithoutSaving() {
    saved(row("queued"))
    assertEquals(0, cost { Transfers.block(context, "source", true) }.saves)
    // Its worker would only find a blocked row and exit.
    assertTrue(jobs().isEmpty())
    assertEquals(0, cost { Transfers.block(context, "source", false) }.saves)
    assertEquals(WorkInfo.State.ENQUEUED, jobs().single().state)
  }

  @Test fun holdingASourceFencesItsRunningRowAndKeepsAnotherSourceGoing() {
    val held = row("running")
    val other = row("queued", "two", "other")
    saved(held)
    assertTrue(Ledger.current(held.getString("id"), "old"))
    assertEquals(1, cost { Transfers.block(context, "source", true) }.saves)
    assertEquals("queued", ledger.read().single().getString("state"))
    assertNotEquals("old", ledger.read().single().getString("attempt"))
    assertFalse(Ledger.current(held.getString("id"), "old"))
    assertTrue(jobs().isEmpty())

    saved(row("running"), other)
    assertEquals(1, cost { Transfers.block(context, "source", true) }.saves)
    assertEquals(other.toString(), ledger.read().last().toString())
    assertEquals(1, jobs().size)
  }

  @Test fun reviewSavesOnlyWhatItChanged() {
    val series = request().put("seriesKey", "series").put("seriesId", "1").put("order", JSONArray(listOf("one", "two")))
    saved(row("complete"), row("queued", "two"))
    // The first review attaches the order, the same one again has nothing to add.
    assertEquals(1, cost { Transfers.endReview(review(series, request("two"))) }.saves)
    val attached = ledger.read().first()
    assertEquals("""["one","two"]""", attached.getJSONArray("order").toString())
    assertEquals("series", attached.getString("seriesKey"))
    assertEquals(0, cost { Transfers.endReview(review(series, request("two"))) }.saves)
    assertEquals(0, cost { Transfers.endReview(review(request("three"))) }.saves)

    series.put("order", JSONArray(listOf("one", "two", "three")))
    assertEquals(1, cost { Transfers.endReview(review(series)) }.saves)
    assertEquals("""["one","two","three"]""", ledger.read().first().getJSONArray("order").toString())
  }

  @Test fun reviewKeepsARecoveryItSavedWhenItRefusesTheRequest() {
    val gone = row("complete")
    ledger.save(listOf(gone))
    val foreign = request("two").put("key", request("three").getString("key"))
    assertEquals(1, cost { assertThrows(Exception::class.java) { review(foreign) } }.saves)
    assertEquals("failed", ledger.read().single().getString("state"))
    assertEquals("missing", ledger.read().single().getString("reason"))
  }

  @Test fun admittingANewRowReadsTheLedgerAndLoginOnce() {
    saved(row("complete", "kept"))
    val token = review(request())
    val key = request().getString("key")
    assertEquals(Cost(reads = 1, saves = 1, credentials = 1, fingerprints = 1),
      cost { assertEquals("added", Transfers.admit(context, token, key, "none")) })
    val (kept, added) = ledger.read()
    assertEquals("kept", kept.getString("mediaId"))
    assertEquals("queued", added.getString("state"))
    assertEquals("binding of login", added.getString("binding"))
    assertEquals(key, added.getString("key"))
    assertEquals(1, jobs().size)
  }

  @Test fun everyAdmissionVerifiesTheLoginAgain() {
    val token = review(request("one"), request("two"), request("three"))
    fun admit(media: String) = Transfers.admit(context, token, request(media).getString("key"), "none")
    for (media in listOf("one", "two")) {
      val cost = cost { assertEquals("added", admit(media)) }
      assertEquals(1, cost.credentials)
      assertEquals(1, cost.fingerprints)
    }
    for (login in listOf("another login", null)) {
      CountedCredentialShadow.authority = login
      assertEquals(0, cost { assertEquals("login", admit("three")) }.saves)
    }
    assertEquals(listOf("one", "two"), ledger.read().map { it.getString("mediaId") })
  }

  @Test fun aReplacementIsAddedToTheLedgerItsRemovalLeft() {
    val changed = row("complete")
    val kept = row("complete", "kept")
    saved(changed, kept)
    ledger.media(changed.getString("id")).writeBytes(ByteArray(4))
    val token = review(request())
    assertEquals("replaced", Transfers.admit(context, token, request().getString("key"), "changed"))
    val (first, second) = ledger.read().also { assertEquals(2, it.size) }
    assertEquals(kept.getString("id"), first.getString("id"))
    assertEquals("queued", second.getString("state"))
    assertEquals(request().getString("key"), second.getString("key"))
    assertNotEquals(changed.getString("id"), second.getString("id"))
    assertFalse(ledger.media(changed.getString("id")).exists())
  }

  @Test fun aHundredAdmissionsLeaveOneSuccessorBehindTheRunningWorker() {
    val requests = (1..100).map { request("$it") }
    val token = review(*requests.toTypedArray())
    val worker = running()
    for (request in requests) assertEquals("added", Transfers.admit(context, token, request.getString("key"), "none"))
    assertEquals(100, ledger.read().count { it.getString("state") == "queued" })
    assertEquals(WorkInfo.State.RUNNING, manager.getWorkInfoById(worker).get()!!.state)
    val waiting = jobs().filter { it.id != worker }
    assertEquals(1, waiting.size)
    val successor = waiting.single()
    assertEquals(WorkInfo.State.BLOCKED, successor.state)

    // Once the worker backs off, the next kick replaces it and its successor with one fresh job.
    SchedulingProbe.release.countDown()
    observed { manager.getWorkInfoById(worker).get()?.let { it.state == WorkInfo.State.ENQUEUED && it.runAttemptCount == 1 } == true }
    Transfers.kick(context)
    observed { jobs().none { it.id == worker || it.id == successor.id } }
    val fresh = jobs().single()
    assertEquals(WorkInfo.State.ENQUEUED, fresh.state)
    assertEquals(0, fresh.runAttemptCount)
    assertTrue(fresh.nextScheduleTimeMillis <= System.currentTimeMillis())
  }
}
