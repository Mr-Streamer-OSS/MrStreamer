package app.mrstreamer.credentials

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val TRANSFORMATION = "AES/GCM/NoPadding"
private const val IV_BYTES = 12
private const val TAG_BITS = 128

/**
 * Custom guide links, one per source id. The guide module owns their removal: [Credentials.retain]
 * never reaches them. Changing the alias or folder loses every link saved before.
 */
val guideLinks = SealedStore(keyAlias = "app.mrstreamer.guide.links", folderName = "guide-links")

/**
 * Secrets sealed with an AES-GCM key the Android Keystore holds under [keyAlias] and never exports,
 * one file per id under `noBackupFilesDir/`[folderName]. Nothing here is backed up or moved to
 * another device, and Android deletes it with the app. A sealed file names its id inside the seal,
 * so one id's file can't stand in for another's. Writes go through [AtomicFile]: a failed write
 * keeps the secret before it. Every failure throws.
 */
class SealedStore internal constructor(
  private val keyAlias: String,
  private val folderName: String,
) {
  /** The secret saved for [id], or null when none is. */
  fun read(context: Context, id: String): String? = synchronized(this) {
    val sealed = sealed(context, id) ?: return null
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
    cipher.updateAAD(id.toByteArray(Charsets.UTF_8))
    String(cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES), Charsets.UTF_8)
  }

  /**
   * What tells the secret saved for [id] from every other ever saved, or null when none is: the
   * bytes its sealing began with, which the Keystore picks at random for each [write]. Every
   * sealed file starts with them in the open. They are made from neither the secret nor the key,
   * so a name outside this store may carry them.
   */
  fun mark(context: Context, id: String): String? = synchronized(this) {
    sealed(context, id)?.let { hex(it.copyOf(IV_BYTES)) }
  }

  /** Saves [secret] for [id], replacing any before it, and answers its [mark]. */
  fun write(context: Context, id: String, secret: String): String = synchronized(this) {
    val cipher = Cipher.getInstance(TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, key())
    cipher.updateAAD(id.toByteArray(Charsets.UTF_8))
    check(cipher.iv.size == IV_BYTES) { "The Keystore chose an IV this format can't hold." }
    val sealed = cipher.iv + cipher.doFinal(secret.toByteArray(Charsets.UTF_8))
    val file = fileOf(context, id)
    val stream = file.startWrite()
    try {
      stream.write(sealed)
      file.finishWrite(stream)
    } catch (cause: Throwable) {
      file.failWrite(stream)
      throw cause
    }
    hex(cipher.iv)
  }

  /** Removes [id]'s secret, with any write of it left halfway. */
  fun remove(context: Context, id: String) = synchronized(this) {
    fileOf(context, id).delete()
    check(files(context).none { it.name.substringBefore('.') == nameOf(id) }) {
      "A credential could not be removed."
    }
  }

  /** Every file here, with any AtomicFile side files. */
  internal fun files(context: Context): List<File> = folder(context).listFiles().orEmpty().toList()

  /** A file name for any id: its UTF-8 bytes in hex. */
  internal fun nameOf(id: String): String = hex(id.toByteArray(Charsets.UTF_8))

  private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

  private fun sealed(context: Context, id: String): ByteArray? {
    val sealed =
      try {
        fileOf(context, id).readFully()
      } catch (_: FileNotFoundException) {
        return null
      }
    require(sealed.size > IV_BYTES) { "A sealed credential is damaged." }
    return sealed
  }

  private fun folder(context: Context): File =
    File(context.noBackupFilesDir, folderName).apply { mkdirs() }

  private fun fileOf(context: Context, id: String) = AtomicFile(File(folder(context), nameOf(id)))

  private fun key(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(keyAlias, null) as SecretKey?)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(
        keyAlias,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return generator.generateKey()
  }
}
