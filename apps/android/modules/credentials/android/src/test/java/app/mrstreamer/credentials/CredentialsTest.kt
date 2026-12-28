package app.mrstreamer.credentials

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.Key
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Only the phone's Keystore is replaced, by keys held in memory; sealing and files are real. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CredentialsTest {
  private val context: Context get() = RuntimeEnvironment.getApplication()
  private val logins get() = File(context.noBackupFilesDir, "credentials")
  private val links get() = File(context.noBackupFilesDir, "guide-links")

  @Before fun prepare() {
    keys.clear()
    Security.addProvider(MemoryKeystore())
  }

  @After fun cleanup() {
    Security.removeProvider("AndroidKeyStore")
    logins.deleteRecursively()
    links.deleteRecursively()
  }

  /** Puts [secret] on the phone as an earlier version of the app left it. */
  private fun installed(alias: String, folder: File, name: String, id: String, secret: String) {
    val key = keys.getOrPut(alias) { SecretKeySpec(ByteArray(32).also(SecureRandom()::nextBytes), "AES") }
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key)
    cipher.updateAAD(id.toByteArray())
    folder.mkdirs()
    File(folder, name).writeBytes(cipher.iv + cipher.doFinal(secret.toByteArray()))
  }

  @Test fun readsWhatEarlierVersionsSaved() {
    installed("app.mrstreamer.credentials", logins, "613a31", "a:1", "login")
    installed("app.mrstreamer.guide.links", links, "613a31", "a:1", "link")

    assertEquals("login", Credentials.read(context, "a:1"))
    assertEquals("link", guideLinks.read(context, "a:1"))
  }

  @Test fun sealsLoginsAndGuideLinksApart() {
    Credentials.write(context, "a:1", "login")
    assertEquals(setOf("app.mrstreamer.credentials"), keys.keys.toSet())
    guideLinks.write(context, "a:1", "link")
    assertEquals(setOf("app.mrstreamer.credentials", "app.mrstreamer.guide.links"), keys.keys.toSet())
    assertEquals(listOf("613a31"), logins.list()?.toList())
    assertEquals(listOf("613a31"), links.list()?.toList())

    Credentials.remove(context, "a:1")
    assertNull(Credentials.read(context, "a:1"))
    assertEquals("link", guideLinks.read(context, "a:1"))

    guideLinks.remove(context, "a:1")
    assertNull(guideLinks.read(context, "a:1"))
  }

  @Test fun retainRemovesUnlistedLoginsAndNoGuideLink() {
    for (id in listOf("kept", "gone")) {
      Credentials.write(context, id, "login $id")
      guideLinks.write(context, id, "link $id")
    }

    Credentials.retain(context, listOf("kept"))
    assertEquals("login kept", Credentials.read(context, "kept"))
    assertNull(Credentials.read(context, "gone"))

    Credentials.retain(context, emptyList())
    assertNull(Credentials.read(context, "kept"))
    assertEquals("link kept", guideLinks.read(context, "kept"))
    assertEquals("link gone", guideLinks.read(context, "gone"))
  }

  @Test fun marksEverySealingApartAndNoOtherWay() {
    assertNull(Credentials.mark(context, "a"))
    installed("app.mrstreamer.credentials", logins, "61", "a", "login")
    val installed = Credentials.mark(context, "a")
    val first = Credentials.write(context, "a", "login")
    assertEquals(first, Credentials.mark(context, "a"))
    assertEquals(first, Credentials.mark(context, "a"))

    // The same login sealed again has another mark.
    val second = Credentials.write(context, "a", "login")
    val other = Credentials.write(context, "b", "login")
    assertEquals(4, setOf(installed, first, second, other).size)
    assertEquals(second, Credentials.mark(context, "a"))
    assertTrue(second.matches(Regex("[0-9a-f]{24}")))

    // Nothing but the bytes a sealed file begins with, which a login that can't be unsealed has too.
    assertEquals(second, File(logins, "61").readBytes().copyOf(12).joinToString("") { "%02x".format(it) })
    keys.clear()
    assertThrows(Exception::class.java) { Credentials.read(context, "a") }
    assertEquals(second, Credentials.mark(context, "a"))

    File(logins, "61").writeBytes(ByteArray(12))
    assertThrows(IllegalArgumentException::class.java) { Credentials.mark(context, "a") }
    Credentials.remove(context, "a")
    assertNull(Credentials.mark(context, "a"))
  }

  /** `Transfers.admit` holds this lock while it checks a login and admits its download. */
  @Test fun loginChangesWaitForTheCredentialsLock() {
    Credentials.write(context, "a", "before")
    val writer = Thread { Credentials.write(context, "a", "after") }
    synchronized(Credentials) {
      writer.start()
      val deadline = System.nanoTime() + 5_000_000_000L
      while (writer.state != Thread.State.BLOCKED && writer.isAlive && System.nanoTime() < deadline) {
        Thread.onSpinWait()
      }
      assertEquals(Thread.State.BLOCKED, writer.state)
      assertEquals("before", Credentials.read(context, "a"))
    }
    writer.join(5_000)
    assertFalse(writer.isAlive)
    assertEquals("after", Credentials.read(context, "a"))
  }

  @Test fun rejectsDamagedAndSubstitutedFiles() {
    logins.mkdirs()
    File(logins, "61").writeBytes(ByteArray(12))
    val truncated = assertThrows(IllegalArgumentException::class.java) { Credentials.read(context, "a") }
    assertEquals("A sealed credential is damaged.", truncated.message)

    Credentials.write(context, "a", "secret")
    File(logins, "61").copyTo(File(logins, "62"), overwrite = true)
    assertThrows(Exception::class.java) { Credentials.read(context, "b") }
  }
}

private val keys: MutableMap<String, SecretKey> = ConcurrentHashMap()

@Suppress("DEPRECATION")
private class MemoryKeystore : Provider("AndroidKeyStore", 1.0, "Keys in memory") {
  init {
    put("KeyStore.AndroidKeyStore", MemoryKeys::class.java.name)
    put("KeyGenerator.AES", MemoryKeyGenerator::class.java.name)
  }
}

class MemoryKeyGenerator : KeyGeneratorSpi() {
  private lateinit var alias: String

  override fun engineInit(params: AlgorithmParameterSpec, random: SecureRandom?) {
    alias = (params as KeyGenParameterSpec).keystoreAlias
  }

  override fun engineInit(random: SecureRandom?) = throw UnsupportedOperationException()

  override fun engineInit(size: Int, random: SecureRandom?) = throw UnsupportedOperationException()

  override fun engineGenerateKey(): SecretKey =
    SecretKeySpec(ByteArray(32).also(SecureRandom()::nextBytes), "AES").also { keys[alias] = it }
}

class MemoryKeys : KeyStoreSpi() {
  override fun engineLoad(stream: InputStream?, password: CharArray?) = Unit

  override fun engineGetKey(alias: String, password: CharArray?): Key? = keys[alias]

  override fun engineContainsAlias(alias: String) = alias in keys

  override fun engineIsKeyEntry(alias: String) = alias in keys

  override fun engineIsCertificateEntry(alias: String) = false

  override fun engineAliases(): Enumeration<String> = Collections.enumeration(keys.keys)

  override fun engineSize() = keys.size

  override fun engineDeleteEntry(alias: String) {
    keys.remove(alias)
  }

  override fun engineGetCertificate(alias: String): Certificate? = null

  override fun engineGetCertificateChain(alias: String): Array<Certificate>? = null

  override fun engineGetCertificateAlias(certificate: Certificate): String? = null

  override fun engineGetCreationDate(alias: String): Date? = null

  override fun engineSetKeyEntry(alias: String, key: Key, password: CharArray?, chain: Array<out Certificate>?) =
    throw UnsupportedOperationException()

  override fun engineSetKeyEntry(alias: String, key: ByteArray, chain: Array<out Certificate>?) =
    throw UnsupportedOperationException()

  override fun engineSetCertificateEntry(alias: String, certificate: Certificate) =
    throw UnsupportedOperationException()

  override fun engineStore(stream: OutputStream?, password: CharArray?) =
    throw UnsupportedOperationException()
}
