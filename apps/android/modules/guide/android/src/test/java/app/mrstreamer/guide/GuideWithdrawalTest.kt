package app.mrstreamer.guide

import org.junit.Assert.*
import org.junit.Assume.assumeFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** A guide its provider withdrew never opens again, whether or not it could be erased at once. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class GuideWithdrawalTest {
  private fun fixture(work: (File) -> Unit) {
    val root = File(RuntimeEnvironment.getApplication().cacheDir, "guide-withdrawal-${java.util.UUID.randomUUID()}")
    root.mkdirs()
    try { work(root) } finally { root.walkTopDown().forEach { it.setWritable(true) }; root.deleteRecursively() }
  }
  private fun folder(root: File, id: String) = root.listFiles()!!.single { File(it, "owner").let { owner -> owner.isFile && owner.readText() == id } }
  /** Saves a published guide of `id`, and answers its generation. */
  private fun saved(root: File, id: String): String {
    GuideOwner(root).attach(id, 1)
    val generation = java.util.UUID.randomUUID().toString()
    val folder = folder(root, id)
    File(folder, "$generation.db").writeText("saved")
    File(folder, "current.json").writeText("{\"id\":\"$generation\",\"fetchedAt\":1,\"until\":999}")
    return generation
  }
  private fun generation(activation: Any?) = ((activation as Map<*, *>)["generation"] as Map<*, *>?)?.get("id")
  private fun GuideOwner.forgotten(id: String) = forget(id).get(5, TimeUnit.SECONDS)
  private fun refused(work: () -> Unit) {
    try { work(); fail("Expected a refusal") } catch (e: GuideFailure) { assertEquals("disk", e.code) }
  }
  private fun markers(root: File) = root.listFiles()!!.filter { it.extension == "revoked" }
  /** Runs `work` while nothing in `id`'s folder can be deleted. */
  private fun undeletable(root: File, id: String, work: () -> Unit) {
    val folder = folder(root, id)
    folder.setWritable(false)
    assumeFalse("root deletes regardless", folder.canWrite())
    try { work() } finally { folder.setWritable(true) }
  }

  /** Runs `work` while a download by `lease` is under way: it reads its headers, which wait for `work`. */
  private fun downloading(owner: GuideOwner, lease: Any?, work: () -> Unit) {
    val entered = CountDownLatch(1); val release = CountDownLatch(1)
    val headers = object : AbstractMap<String, String>() {
      override val entries: Set<Map.Entry<String, String>> get() { entered.countDown(); release.await(20, TimeUnit.SECONDS); return emptySet() }
    }
    assertTrue(owner.begin(lease as String, "download"))
    val download = owner.prepare(lease, "download", "http://127.0.0.1:1/guide", headers, emptyList(), emptyList(), 0, 0, 86400000)
    try { assertTrue(entered.await(20, TimeUnit.SECONDS)); work() } finally { release.countDown() }
    assertNotEquals("ok", download.get(20, TimeUnit.SECONDS)["kind"])
  }

  @Test fun aWithdrawnGuideOpensOnlyOnceErased() = fixture { root ->
    val good = saved(root, "xtream:a")
    val owner = GuideOwner(root)
    assertEquals(good, generation(owner.attach("xtream:a", 1)))
    owner.revoke("xtream:a")
    refused { owner.attach("xtream:a", 1) }
    assertTrue(owner.forgotten("xtream:a"))
    assertNull(generation(owner.attach("xtream:a", 1)))
    assertEquals(emptyList<File>(), markers(root))
  }

  @Test fun aGuideThatCouldNotBeErasedIsRefusedUntilItIs() = fixture { root ->
    saved(root, "xtream:a")
    val owner = GuideOwner(root)
    owner.attach("xtream:a", 1)
    undeletable(root, "xtream:a") {
      assertFalse(owner.forgotten("xtream:a"))
      refused { owner.attach("xtream:a", 1) }
      refused { owner.attach("xtream:a", 2) }
    }
    val activation = owner.attach("xtream:a", 2)
    assertNull(generation(activation)); assertNull(activation["error"])
    assertEquals(emptyList<File>(), markers(root))
    assertFalse(root.walkTopDown().any { it.extension == "db" })
  }

  @Test fun aRestartRemembersTheWithdrawalAndKeepsOtherGuides() = fixture { root ->
    saved(root, "xtream:a"); val other = saved(root, "xtream:b")
    undeletable(root, "xtream:a") {
      assertFalse(GuideOwner(root).forgotten("xtream:a"))
      val owner = GuideOwner(root)
      val restored = owner.restore(listOf("xtream:a", "xtream:b"), emptyList())
      assertEquals(listOf("xtream:b"), restored.map { it["subscriptionId"] })
      assertEquals(other, generation(restored.single()["activation"]))
      refused { owner.attach("xtream:a", 1) }
    }
    val restored = GuideOwner(root).restore(listOf("xtream:a", "xtream:b"), emptyList())
    assertEquals(listOf(null, other), restored.map { generation(it["activation"]) })
    assertEquals(emptyList<File>(), markers(root))
  }

  @Test fun aRestartBeforeTheErasureIsAskedForStillRefusesTheGuide() = fixture { root ->
    val good = saved(root, "xtream:a"); val other = saved(root, "xtream:b")
    val owner = GuideOwner(root)
    assertEquals(good, generation(owner.attach("xtream:a", 1)))
    // The module's revoke, whose process ends before a worker reaches forget.
    assertTrue(owner.withdraw("xtream:a"))
    assertEquals(1, markers(root).size)
    refused { owner.attach("xtream:a", 1) }
    assertTrue(File(folder(root, "xtream:a"), "$good.db").exists())
    val restored = GuideOwner(root).restore(listOf("xtream:a", "xtream:b"), emptyList())
    assertEquals(listOf(null, other), restored.map { generation(it["activation"]) })
    assertEquals(emptyList<File>(), markers(root))
  }

  @Test fun aRestartBeforeTheErasureStillRefusesTheGuide() = fixture { root ->
    saved(root, "xtream:a"); val other = saved(root, "xtream:b")
    val owner = GuideOwner(root)
    lateinit var erased: CompletableFuture<Boolean>
    downloading(owner, owner.attach("xtream:a", 1)["lease"]) {
      erased = owner.forget("xtream:a")
      assertFalse(erased.isDone)
      assertTrue(File(folder(root, "xtream:a"), "current.json").exists())
      refused { owner.attach("xtream:a", 1) }
      val restored = GuideOwner(root).restore(listOf("xtream:a", "xtream:b"), emptyList())
      assertEquals(listOf(null, other), restored.map { generation(it["activation"]) })
    }
    assertTrue(erased.get(5, TimeUnit.SECONDS))
    assertEquals(emptyList<File>(), markers(root))
  }

  @Test fun aWithdrawalThatCannotBeWrittenFailsAtOnceAndStaysRefused() = fixture { root ->
    saved(root, "xtream:a")
    val owner = GuideOwner(root)
    downloading(owner, owner.attach("xtream:a", 1)["lease"]) {
      root.setWritable(false)
      assumeFalse("root writes regardless", root.canWrite())
      val erased = try { owner.forget("xtream:a") } finally { root.setWritable(true) }
      assertTrue(erased.isDone); assertFalse(erased.get())
      refused { owner.attach("xtream:a", 1) }
    }
    refused { owner.attach("xtream:a", 1) }
    assertTrue(owner.forgotten("xtream:a"))
    assertNull(generation(owner.attach("xtream:a", 1)))
  }

  @Test fun restoringWaitsForADownloadBeforeErasingItsGuide() = fixture { root ->
    saved(root, "xtream:a")
    val owner = GuideOwner(root)
    lateinit var restoring: Thread
    downloading(owner, owner.attach("xtream:a", 1)["lease"]) {
      restoring = thread { owner.restore(emptyList(), emptyList()) }
      while (restoring.state !in setOf(Thread.State.WAITING, Thread.State.TERMINATED)) Thread.sleep(5)
      assertTrue(File(folder(root, "xtream:a"), "current.json").exists())
    }
    restoring.join(20000)
    assertEquals(emptyList<File>(), root.listFiles()!!.toList())
  }

  @Test fun aGuideAttachedWhileRestoringWaitsGoesWithItsFolder() = fixture { root ->
    saved(root, "xtream:a"); val other = saved(root, "xtream:b")
    val owner = GuideOwner(root)
    lateinit var restoring: Thread
    lateinit var raced: Map<String, Any?>
    downloading(owner, owner.attach("xtream:a", 1)["lease"]) {
      restoring = thread { owner.restore(emptyList(), emptyList()) }
      while (restoring.state !in setOf(Thread.State.WAITING, Thread.State.TERMINATED)) Thread.sleep(5)
      raced = owner.attach("xtream:b", 1)
      assertEquals(other, generation(raced))
    }
    restoring.join(20000)
    assertFalse(owner.begin(raced["lease"] as String, "read"))
    assertNull(generation(owner.attach("xtream:b", 1)))
  }

  @Test fun aProviderRemovedWithItsGuideCanBeAddedAgain() = fixture { root ->
    saved(root, "xtream:a")
    val owner = GuideOwner(root)
    owner.revoke("xtream:a")
    owner.restore(emptyList(), emptyList())
    assertNull(generation(owner.attach("xtream:a", 1)))
  }

  @Test fun aGuideThatCannotBeRestoredLeavesTheOthers() = fixture { root ->
    val other = saved(root, "xtream:b")
    val owner = GuideOwner(root)
    fun restored(vararg ids: String) = owner.restore(ids.toList(), emptyList()).map { it["subscriptionId"] to generation(it["activation"]) }
    assertEquals(listOf("xtream:b" to other), restored("", "xtream:b"))
    assertEquals(1, root.listFiles()!!.size)
    root.setWritable(false)
    assumeFalse("root writes regardless", root.canWrite())
    try { assertEquals(listOf("xtream:new" to null, "xtream:b" to other), restored("xtream:new", "xtream:b")) } finally { root.setWritable(true) }
  }

  @Test fun aRemovedProvidersMarkerGoesWithItsGuide() = fixture { root ->
    saved(root, "xtream:a")
    undeletable(root, "xtream:a") { assertFalse(GuideOwner(root).forgotten("xtream:a")) }
    assertEquals(1, markers(root).size)
    GuideOwner(root).restore(emptyList(), emptyList())
    assertEquals(emptyList<File>(), root.listFiles()!!.toList())
  }

  @Test fun anUnreadableGuideThatWasNotWithdrawnStillReportsItsDisk() = fixture { root ->
    saved(root, "xtream:a")
    File(folder(root, "xtream:a"), "current.json").writeText("damaged")
    val activation = GuideOwner(root).restore(listOf("xtream:a"), emptyList()).single()["activation"] as Map<*, *>
    assertNull(generation(activation)); assertEquals("disk", activation["error"])
    assertEquals("damaged", File(folder(root, "xtream:a"), "current.json").readText())
  }
}
