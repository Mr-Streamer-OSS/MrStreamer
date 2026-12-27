import type { AppError } from "@mrstreamer/contracts/errors";
import { fullCatalogue } from "@mrstreamer/mobile/language";

/**
 * Downloads: its screen, the top bar's Downloads button and the queue state it says, the details'
 * download buttons and sheets, a series' season and whole-series downloads, and the reasons
 * downloads.ts keeps in English with a failed download. Title, episode and provider names come
 * from the provider, never from here. Wording follows the desktop's where it says the same.
 */
export const t = fullCatalogue(
  {
    // The top bar's button.
    Wait: "Wait",
    "{name}, {progress} downloaded": "{name}, {progress} downloaded",
    "{count} queued": { one: "{count} queued", other: "{count} queued" },
    "{count} paused": { one: "{count} paused", other: "{count} paused" },
    "{count} failed, open Downloads to retry": {
      one: "{count} failed, open Downloads to retry",
      other: "{count} failed, open Downloads to retry",
    },
    // The screen.
    "A download continues in the background; the next starts once the app is open.":
      "A download continues in the background; the next starts once the app is open.",
    "Couldn't read your downloads.": "Couldn't read your downloads.",
    "Your downloads were saved by a newer version of Mr. Streamer.":
      "Your downloads were saved by a newer version of Mr. Streamer.",
    "Nothing was changed. Try again.": "Nothing was changed. Try again.",
    "Update Mr. Streamer to open them. Nothing was changed.":
      "Update Mr. Streamer to open them. Nothing was changed.",
    "Your downloads couldn't be read. Nothing was changed.":
      "Your downloads couldn't be read. Nothing was changed.",
    "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.",
    "season {season} episode {episode}": "season {season} episode {episode}",
    "special {episode}": "special {episode}",
    None: "None",
    // How a download stands.
    "Download failed": "Download failed",
    // The download button, as VoiceOver says it.
    "Queued, download": "Queued, download",
    "Waiting for playback, download": "Waiting for playback, download",
    "Paused, download": "Paused, download",
    "Download failed, {reason}": "Download failed, {reason}",
    "File missing, download": "File missing, download",
    // What can be done, and why it couldn't.
    Pause: "Pause",
    Resume: "Resume",
    "Couldn't pause {name}": "Couldn't pause {name}",
    "Couldn't resume {name}": "Couldn't resume {name}",
    "Couldn't move {name}": "Couldn't move {name}",
    "Couldn't retry {name}": "Couldn't retry {name}",
    // Reasons downloads.ts keeps in English (`inLanguage`).
    "This download stopped.": "This download stopped.",
    "The file arrived incomplete.": "The file arrived incomplete.",
    "This download's record is damaged, so it can't be removed safely yet.":
      "This download's record is damaged, so it can't be removed safely yet.",
    "This download's last result isn't written down yet.":
      "This download's last result isn't written down yet.",
    "The pause couldn't be kept.": "The pause couldn't be kept.",
    "The download couldn't be resumed.": "The download couldn't be resumed.",
    "The new order couldn't be kept.": "The new order couldn't be kept.",
    // A series' bulk downloads.
    "{count} episodes": { one: "{count} episode", other: "{count} episodes" },
    "{count} missing copies removed and not queued again.": {
      one: "{count} missing copy removed and not queued again.",
      other: "{count} missing copies removed and not queued again.",
    },
    "{count} failed: {error}": { one: "{count} failed: {error}", other: "{count} failed: {error}" },
    "Retry failed": "Retry failed",
  },
  {
    "nl-NL": {
      Wait: "Wacht",
      "{name}, {progress} downloaded": "{name}, {progress} gedownload",
      "{count} queued": { one: "{count} in de wachtrij", other: "{count} in de wachtrij" },
      "{count} paused": { one: "{count} gepauzeerd", other: "{count} gepauzeerd" },
      "{count} failed, open Downloads to retry": {
        one: "{count} mislukt, open Downloads om opnieuw te proberen",
        other: "{count} mislukt, open Downloads om opnieuw te proberen",
      },
      "A download continues in the background; the next starts once the app is open.":
        "Een download gaat op de achtergrond door; de volgende begint zodra de app open is.",
      "Couldn't read your downloads.": "Je downloads konden niet worden gelezen.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Je downloads zijn bewaard door een nieuwere versie van Mr. Streamer.",
      "Nothing was changed. Try again.": "Er is niets gewijzigd. Probeer het opnieuw.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Werk Mr. Streamer bij om ze te openen. Er is niets gewijzigd.",
      "Your downloads couldn't be read. Nothing was changed.":
        "Je downloads konden niet worden gelezen. Er is niets gewijzigd.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Je downloads zijn bewaard door een nieuwere versie van Mr. Streamer. Er is niets gewijzigd.",
      "season {season} episode {episode}": "seizoen {season} aflevering {episode}",
      "special {episode}": "special {episode}",
      None: "Geen",
      "Download failed": "Download mislukt",
      "Queued, download": "In de wachtrij, downloaden",
      "Waiting for playback, download": "Wacht op afspelen, downloaden",
      "Paused, download": "Gepauzeerd, downloaden",
      "Download failed, {reason}": "Download mislukt, {reason}",
      "File missing, download": "Bestand ontbreekt, downloaden",
      Pause: "Pauzeren",
      Resume: "Hervatten",
      "Couldn't pause {name}": "{name} kon niet worden gepauzeerd",
      "Couldn't resume {name}": "{name} kon niet worden hervat",
      "Couldn't move {name}": "{name} kon niet worden verplaatst",
      "Couldn't retry {name}": "{name} kon niet opnieuw worden geprobeerd",
      "This download stopped.": "Deze download is gestopt.",
      "The file arrived incomplete.": "Het bestand kwam onvolledig binnen.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "De gegevens van deze download zijn beschadigd, dus hij kan nog niet veilig worden verwijderd.",
      "This download's last result isn't written down yet.":
        "Het laatste resultaat van deze download is nog niet vastgelegd.",
      "The pause couldn't be kept.": "De pauze kon niet worden bewaard.",
      "The download couldn't be resumed.": "De download kon niet worden hervat.",
      "The new order couldn't be kept.": "De nieuwe volgorde kon niet worden bewaard.",
      "{count} episodes": { one: "{count} aflevering", other: "{count} afleveringen" },
      "{count} missing copies removed and not queued again.": {
        one: "{count} ontbrekende kopie verwijderd en niet opnieuw in de wachtrij gezet.",
        other: "{count} ontbrekende kopieën verwijderd en niet opnieuw in de wachtrij gezet.",
      },
      "{count} failed: {error}": {
        one: "{count} mislukt: {error}",
        other: "{count} mislukt: {error}",
      },
      "Retry failed": "Mislukte opnieuw proberen",
    },
    "fr-FR": {
      Wait: "Attente",
      "{name}, {progress} downloaded": "{name}, {progress} téléchargés",
      "{count} queued": { one: "{count} en file d'attente", other: "{count} en file d'attente" },
      "{count} paused": { one: "{count} en pause", other: "{count} en pause" },
      "{count} failed, open Downloads to retry": {
        one: "{count} en échec, ouvrez Téléchargements pour réessayer",
        other: "{count} en échec, ouvrez Téléchargements pour réessayer",
      },
      "A download continues in the background; the next starts once the app is open.":
        "Un téléchargement continue en arrière-plan ; le suivant commence dès que l'app est ouverte.",
      "Couldn't read your downloads.": "Impossible de lire vos téléchargements.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Vos téléchargements ont été enregistrés par une version plus récente de Mr. Streamer.",
      "Nothing was changed. Try again.": "Rien n’a été modifié. Réessayez.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Mettez à jour Mr. Streamer pour les ouvrir. Rien n’a été modifié.",
      "Your downloads couldn't be read. Nothing was changed.":
        "Impossible de lire vos téléchargements. Rien n’a été modifié.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Vos téléchargements ont été enregistrés par une version plus récente de Mr. Streamer. Rien n’a été modifié.",
      "season {season} episode {episode}": "saison {season} épisode {episode}",
      "special {episode}": "spécial {episode}",
      None: "Aucun",
      "Download failed": "Échec du téléchargement",
      "Queued, download": "En file d'attente, télécharger",
      "Waiting for playback, download": "En attente de la lecture, télécharger",
      "Paused, download": "En pause, télécharger",
      "Download failed, {reason}": "Échec du téléchargement, {reason}",
      "File missing, download": "Fichier manquant, télécharger",
      Pause: "Mettre en pause",
      Resume: "Reprendre",
      "Couldn't pause {name}": "Impossible de mettre {name} en pause",
      "Couldn't resume {name}": "Impossible de reprendre {name}",
      "Couldn't move {name}": "Impossible de déplacer {name}",
      "Couldn't retry {name}": "Impossible de réessayer {name}",
      "This download stopped.": "Ce téléchargement s'est arrêté.",
      "The file arrived incomplete.": "Le fichier est arrivé incomplet.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "Les données de ce téléchargement sont endommagées ; il ne peut pas encore être supprimé sans risque.",
      "This download's last result isn't written down yet.":
        "Le dernier résultat de ce téléchargement n'est pas encore enregistré.",
      "The pause couldn't be kept.": "La pause n'a pas pu être conservée.",
      "The download couldn't be resumed.": "Le téléchargement n'a pas pu reprendre.",
      "The new order couldn't be kept.": "Le nouvel ordre n'a pas pu être conservé.",
      "{count} episodes": { one: "{count} épisode", other: "{count} épisodes" },
      "{count} missing copies removed and not queued again.": {
        one: "{count} copie manquante supprimée et pas remise en file d'attente.",
        other: "{count} copies manquantes supprimées et pas remises en file d'attente.",
      },
      "{count} failed: {error}": {
        one: "{count} en échec : {error}",
        other: "{count} en échec : {error}",
      },
      "Retry failed": "Réessayer les échecs",
    },
    "de-DE": {
      Wait: "Warten",
      "{name}, {progress} downloaded": "{name}, {progress} heruntergeladen",
      "{count} queued": {
        one: "{count} in der Warteschlange",
        other: "{count} in der Warteschlange",
      },
      "{count} paused": { one: "{count} pausiert", other: "{count} pausiert" },
      "{count} failed, open Downloads to retry": {
        one: "{count} fehlgeschlagen, zum erneuten Versuch Downloads öffnen",
        other: "{count} fehlgeschlagen, zum erneuten Versuch Downloads öffnen",
      },
      "A download continues in the background; the next starts once the app is open.":
        "Ein Download läuft im Hintergrund weiter; der nächste beginnt, sobald die App geöffnet ist.",
      "Couldn't read your downloads.": "Deine Downloads konnten nicht gelesen werden.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Deine Downloads wurden von einer neueren Version von Mr. Streamer gespeichert.",
      "Nothing was changed. Try again.": "Es wurde nichts geändert. Versuch es erneut.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Aktualisiere Mr. Streamer, um sie zu öffnen. Es wurde nichts geändert.",
      "Your downloads couldn't be read. Nothing was changed.":
        "Deine Downloads konnten nicht gelesen werden. Es wurde nichts geändert.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Deine Downloads wurden von einer neueren Version von Mr. Streamer gespeichert. Es wurde nichts geändert.",
      "season {season} episode {episode}": "Staffel {season} Folge {episode}",
      "special {episode}": "Special {episode}",
      None: "Keine",
      "Download failed": "Download fehlgeschlagen",
      "Queued, download": "In der Warteschlange, herunterladen",
      "Waiting for playback, download": "Wartet auf Wiedergabe, herunterladen",
      "Paused, download": "Pausiert, herunterladen",
      "Download failed, {reason}": "Download fehlgeschlagen, {reason}",
      "File missing, download": "Datei fehlt, herunterladen",
      Pause: "Pausieren",
      Resume: "Fortsetzen",
      "Couldn't pause {name}": "{name} konnte nicht pausiert werden",
      "Couldn't resume {name}": "{name} konnte nicht fortgesetzt werden",
      "Couldn't move {name}": "{name} konnte nicht verschoben werden",
      "Couldn't retry {name}": "{name} konnte nicht erneut versucht werden",
      "This download stopped.": "Dieser Download wurde angehalten.",
      "The file arrived incomplete.": "Die Datei kam unvollständig an.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "Der Eintrag dieses Downloads ist beschädigt, daher kann er noch nicht sicher entfernt werden.",
      "This download's last result isn't written down yet.":
        "Das letzte Ergebnis dieses Downloads ist noch nicht gespeichert.",
      "The pause couldn't be kept.": "Die Pause konnte nicht gespeichert werden.",
      "The download couldn't be resumed.": "Der Download konnte nicht fortgesetzt werden.",
      "The new order couldn't be kept.": "Die neue Reihenfolge konnte nicht gespeichert werden.",
      "{count} episodes": { one: "{count} Folge", other: "{count} Folgen" },
      "{count} missing copies removed and not queued again.": {
        one: "{count} fehlende Kopie entfernt und nicht erneut eingereiht.",
        other: "{count} fehlende Kopien entfernt und nicht erneut eingereiht.",
      },
      "{count} failed: {error}": {
        one: "{count} fehlgeschlagen: {error}",
        other: "{count} fehlgeschlagen: {error}",
      },
      "Retry failed": "Fehlgeschlagene erneut versuchen",
    },
    "es-ES": {
      Wait: "Espera",
      "{name}, {progress} downloaded": "{name}, {progress} descargado",
      "{count} queued": { one: "{count} en cola", other: "{count} en cola" },
      "{count} paused": { one: "{count} en pausa", other: "{count} en pausa" },
      "{count} failed, open Downloads to retry": {
        one: "{count} fallida, abre Descargas para reintentar",
        other: "{count} fallidas, abre Descargas para reintentar",
      },
      "A download continues in the background; the next starts once the app is open.":
        "Una descarga sigue en segundo plano; la siguiente empieza cuando la app está abierta.",
      "Couldn't read your downloads.": "No se pudieron leer tus descargas.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Tus descargas las guardó una versión más reciente de Mr. Streamer.",
      "Nothing was changed. Try again.": "No se ha cambiado nada. Vuelve a intentarlo.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Actualiza Mr. Streamer para abrirlas. No se ha cambiado nada.",
      "Your downloads couldn't be read. Nothing was changed.":
        "No se pudieron leer tus descargas. No se ha cambiado nada.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Tus descargas las guardó una versión más reciente de Mr. Streamer. No se ha cambiado nada.",
      "season {season} episode {episode}": "temporada {season} episodio {episode}",
      "special {episode}": "especial {episode}",
      None: "Ninguna",
      "Download failed": "Descarga fallida",
      "Queued, download": "En cola, descargar",
      "Waiting for playback, download": "Esperando a la reproducción, descargar",
      "Paused, download": "En pausa, descargar",
      "Download failed, {reason}": "Descarga fallida, {reason}",
      "File missing, download": "Falta el archivo, descargar",
      Pause: "Pausar",
      Resume: "Reanudar",
      "Couldn't pause {name}": "No se pudo pausar {name}",
      "Couldn't resume {name}": "No se pudo reanudar {name}",
      "Couldn't move {name}": "No se pudo mover {name}",
      "Couldn't retry {name}": "No se pudo reintentar {name}",
      "This download stopped.": "Esta descarga se detuvo.",
      "The file arrived incomplete.": "El archivo llegó incompleto.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "El registro de esta descarga está dañado, así que aún no se puede quitar con seguridad.",
      "This download's last result isn't written down yet.":
        "El último resultado de esta descarga aún no está guardado.",
      "The pause couldn't be kept.": "No se pudo mantener la pausa.",
      "The download couldn't be resumed.": "No se pudo reanudar la descarga.",
      "The new order couldn't be kept.": "No se pudo mantener el nuevo orden.",
      "{count} episodes": { one: "{count} episodio", other: "{count} episodios" },
      "{count} missing copies removed and not queued again.": {
        one: "{count} copia que faltaba quitada y no puesta de nuevo en cola.",
        other: "{count} copias que faltaban quitadas y no puestas de nuevo en cola.",
      },
      "{count} failed: {error}": {
        one: "{count} fallido: {error}",
        other: "{count} fallidos: {error}",
      },
      "Retry failed": "Reintentar las fallidas",
    },
  },
);

/** The English reasons downloads.ts keeps with a failed download, said here in the language. */
const KEPT = [
  "This download stopped.",
  "You seem to be offline.",
  "The download couldn't go on from where it stopped.",
  "The file arrived incomplete.",
  "This download's record is damaged, so it can't be removed safely yet.",
  "This download's last result isn't written down yet.",
  "Stop playing this copy first.",
  "The old copy is still closing. Try again.",
  "The pause couldn't be kept.",
  "The download couldn't be resumed.",
  "The new order couldn't be kept.",
  "Your downloads couldn't be read. Nothing was changed.",
  "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.",
] as const satisfies readonly Parameters<typeof t>[0][];

/**
 * A network failure's detail as earlier versions saved it, in the language of the day: the offline
 * sentence, or the generic one, which describeError already says.
 */
const SAVED_TRANSLATED = new Map<string, (typeof KEPT)[number] | "">([
  ["Je lijkt offline te zijn.", "You seem to be offline."],
  ["Vous semblez hors ligne.", "You seem to be offline."],
  ["Du scheinst offline zu sein.", "You seem to be offline."],
  ["Parece que no tienes conexión.", "You seem to be offline."],
  ["The connection to the provider failed.", ""],
  ["De verbinding met de provider is mislukt.", ""],
  ["La connexion au fournisseur a échoué.", ""],
  ["Die Verbindung zum Anbieter ist fehlgeschlagen.", ""],
  ["Falló la conexión con el proveedor.", ""],
]);

/** `detail` in the interface language when it is one of downloads.ts's own; else as it came. */
function said(detail: string): string {
  const kept = KEPT.find((each) => each === detail);

  return kept ? t(kept) : detail;
}

/**
 * `error` with downloads.ts's English reason in the interface language, for errors.ts's
 * `describeError`. The stored record keeps its English, which every version reads.
 */
export function inLanguage(error: AppError): AppError {
  if (error.kind === "unexpected") return { ...error, detail: said(error.detail) };

  if (error.kind === "stream" && "detail" in error.failure) {
    const { detail } = error.failure;
    const saved = error.failure.kind === "network" ? SAVED_TRANSLATED.get(detail) : undefined;

    return { ...error, failure: { ...error.failure, detail: said(saved ?? detail) } };
  }

  return error;
}
