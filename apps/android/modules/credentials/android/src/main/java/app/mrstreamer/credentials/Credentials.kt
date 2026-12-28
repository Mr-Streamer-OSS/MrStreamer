package app.mrstreamer.credentials

import android.content.Context
import java.io.File

/**
 * Each saved source's authority (its server and login, or its playlist link) in a [SealedStore],
 * one file per source id under `noBackupFilesDir/credentials`. Changing the alias or folder loses
 * every login saved before.
 *
 * The transfers module's native code calls [read] with the source id and gets the same JSON the
 * app wrote, without a JS runtime: see apps/android/README.md for its shape. Every failure throws;
 * callers treat any of them as "the secret is unavailable, ask again".
 *
 * Every call locks this object: `Transfers.admit` holds the same lock so that a login can't change
 * while it admits a download.
 */
object Credentials {
  private val store =
    SealedStore(keyAlias = "app.mrstreamer.credentials", folderName = "credentials")

  /** The authority saved for [id], or null when none is. */
  @JvmStatic
  fun read(context: Context, id: String): String? = synchronized(this) { store.read(context, id) }

  /** What tells the authority saved for [id] from any before it ([SealedStore.mark]). */
  fun mark(context: Context, id: String): String? = synchronized(this) { store.mark(context, id) }

  /** Saves [secret] for [id], replacing any before it, and answers its [mark]. */
  @JvmStatic
  fun write(context: Context, id: String, secret: String): String =
    synchronized(this) { store.write(context, id, secret) }

  /** Removes [id]'s authority, with any write of it left halfway. */
  @JvmStatic
  fun remove(context: Context, id: String) = synchronized(this) { store.remove(context, id) }

  /**
   * Removes every authority whose id isn't in [ids]: called only after an authoritative registry
   * read (or genuine first launch), such as after an app is killed between saving a login and
   * listing it.
   */
  @JvmStatic
  fun retain(context: Context, ids: Collection<String>) = synchronized(this) {
    val kept = ids.map(store::nameOf).toSet()
    val others = store.files(context).filter { it.name.substringBefore('.') !in kept }
    for (file in others) file.delete()
    check(others.none(File::exists)) { "A credential could not be removed." }
  }
}
