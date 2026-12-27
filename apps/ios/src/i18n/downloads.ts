import type { AppError } from "@mrstreamer/contracts/errors";
import { catalogue } from "./catalogue.ts";

/**
 * Downloads: its screen, the top bar's Downloads button and the queue state it says, the details'
 * download buttons and sheets, a series' season and whole-series downloads, and the reasons
 * downloads.ts keeps in English with a failed download. Title, episode and provider names come
 * from the provider, never from here. Wording follows the desktop's where it says the same.
 */
export const t = catalogue(
  {
    // The top bar's button.
    Downloads: "Downloads",
    "Downloads, {status}": "Downloads, {status}",
    Wait: "Wait",
    "{name}, {progress} downloaded": "{name}, {progress} downloaded",
    "{count} queued": { one: "{count} queued", other: "{count} queued" },
    "{count} paused": { one: "{count} paused", other: "{count} paused" },
    "{count} failed, open Downloads to retry": {
      one: "{count} failed, open Downloads to retry",
      other: "{count} failed, open Downloads to retry",
    },
    // The screen.
    Queue: "Queue",
    "On this device": "On this device",
    "{size} on this device": "{size} on this device",
    "{size} free": "{size} free",
    "A download continues in the background; the next starts once the app is open.":
      "A download continues in the background; the next starts once the app is open.",
    "Nothing downloaded yet.": "Nothing downloaded yet.",
    "Download a movie or an episode from its details.":
      "Download a movie or an episode from its details.",
    "Couldn't read your downloads.": "Couldn't read your downloads.",
    "Your downloads were saved by a newer version of Mr. Streamer.":
      "Your downloads were saved by a newer version of Mr. Streamer.",
    "Nothing was changed. Try again.": "Nothing was changed. Try again.",
    "Update Mr. Streamer to open them. Nothing was changed.":
      "Update Mr. Streamer to open them. Nothing was changed.",
    "Try again": "Try again",
    "Your downloads couldn't be read. Nothing was changed.":
      "Your downloads couldn't be read. Nothing was changed.",
    "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.",
    "Provider removed, copy kept": "Provider removed, copy kept",
    "season {season} episode {episode}": "season {season} episode {episode}",
    "special {episode}": "special {episode}",
    None: "None",
    Unavailable: "Unavailable",
    Delete: "Delete",
    // How a download stands.
    Queued: "Queued",
    Waiting: "Waiting",
    "Waiting for playback": "Waiting for playback",
    "Waiting while {subscription} plays": "Waiting while {subscription} plays",
    Paused: "Paused",
    Starting: "Starting",
    "started again": "started again",
    "{received} of {size}": "{received} of {size}",
    Downloading: "Downloading",
    "Downloading {percent}": "Downloading {percent}",
    "Download failed": "Download failed",
    Downloaded: "Downloaded",
    "File missing": "File missing",
    "Disk full. Free some space, then retry.": "Disk full. Free some space, then retry.",
    "Disk full. Free {size}, then retry.": "Disk full. Free {size}, then retry.",
    "The downloads folder can't be written. Retry, or check the disk.":
      "The downloads folder can't be written. Retry, or check the disk.",
    // The download button, as VoiceOver says it.
    Download: "Download",
    "Queued, download": "Queued, download",
    "Waiting for playback, download": "Waiting for playback, download",
    "Paused, download": "Paused, download",
    "Download failed, {reason}": "Download failed, {reason}",
    "File missing, download": "File missing, download",
    // What can be done, and why it couldn't.
    Pause: "Pause",
    Resume: "Resume",
    "Move {name} up": "Move {name} up",
    "Move {name} down": "Move {name} down",
    "Cancel download": "Cancel download",
    Retry: "Retry",
    Remove: "Remove",
    "Play offline": "Play offline",
    "Delete download": "Delete download",
    Cancel: "Cancel",
    "Keep downloading": "Keep downloading",
    "Cancel downloading {name}?": "Cancel downloading {name}?",
    "Delete the {size} copy of {name}?": "Delete the {size} copy of {name}?",
    "Delete the copy of {name}?": "Delete the copy of {name}?",
    "Couldn't download {name}": "Couldn't download {name}",
    "Couldn't remove {name}": "Couldn't remove {name}",
    "Couldn't pause {name}": "Couldn't pause {name}",
    "Couldn't resume {name}": "Couldn't resume {name}",
    "Couldn't move {name}": "Couldn't move {name}",
    "Couldn't retry {name}": "Couldn't retry {name}",
    // Reasons downloads.ts keeps in English (`inLanguage`).
    "This download stopped.": "This download stopped.",
    "You seem to be offline.": "You seem to be offline.",
    "The download couldn't go on from where it stopped.":
      "The download couldn't go on from where it stopped.",
    "The file arrived incomplete.": "The file arrived incomplete.",
    "This download's record is damaged, so it can't be removed safely yet.":
      "This download's record is damaged, so it can't be removed safely yet.",
    "This download's last result isn't written down yet.":
      "This download's last result isn't written down yet.",
    "Stop playing this copy first.": "Stop playing this copy first.",
    "The old copy is still closing. Try again.": "The old copy is still closing. Try again.",
    "The pause couldn't be kept.": "The pause couldn't be kept.",
    "The download couldn't be resumed.": "The download couldn't be resumed.",
    "The new order couldn't be kept.": "The new order couldn't be kept.",
    // A series' bulk downloads.
    "{count} episodes": { one: "{count} episode", other: "{count} episodes" },
    "Whole series": "Whole series",
    "{held} of {total} saved or queued": "{held} of {total} saved or queued",
    "Adding {done} of {total}": "Adding {done} of {total}",
    "Cancel remaining": "Cancel remaining",
    "Download {name}?": "Download {name}?",
    "Download all of {name}?": "Download all of {name}?",
    "Download {episodes}": "Download {episodes}",
    "Download {remaining} and replace {count} missing": {
      one: "Download {remaining} and replace {count} missing",
      other: "Download {remaining} and replace {count} missing",
    },
    "Replace {count} missing files": {
      one: "Replace {count} missing file",
      other: "Replace {count} missing files",
    },
    "{episodes} in {seasons} seasons.": "{episodes} in {seasons} seasons.",
    "{count} already saved or queued.": {
      one: "{count} already saved or queued.",
      other: "{count} already saved or queued.",
    },
    "{count} failed and will be retried.": {
      one: "{count} failed and will be retried.",
      other: "{count} failed and will be retried.",
    },
    "{count} saved files are missing.": {
      one: "{count} saved file is missing.",
      other: "{count} saved files are missing.",
    },
    "Size unavailable.": "Size unavailable.",
    "Uses the selected version.": "Uses the selected version.",
    "All {count} episodes are saved or queued.": {
      one: "{count} episode is saved or queued.",
      other: "All {count} episodes are saved or queued.",
    },
    "{count} queued.": { one: "{count} queued.", other: "{count} queued." },
    "{count} retried.": { one: "{count} retried.", other: "{count} retried." },
    "{count} replaced.": { one: "{count} replaced.", other: "{count} replaced." },
    "{count} changed meanwhile and stayed as they were.": {
      one: "{count} changed meanwhile and stayed as they were.",
      other: "{count} changed meanwhile and stayed as they were.",
    },
    "{count} missing copies removed and not queued again.": {
      one: "{count} missing copy removed and not queued again.",
      other: "{count} missing copies removed and not queued again.",
    },
    "{count} failed: {error}": { one: "{count} failed: {error}", other: "{count} failed: {error}" },
    "Cancelled before {episodes}.": "Cancelled before {episodes}.",
    "Stopped before {episodes}: the provider signed in anew or was removed.":
      "Stopped before {episodes}: the provider signed in anew or was removed.",
    "Stopped before {episodes}: a version was chosen meanwhile.":
      "Stopped before {episodes}: a version was chosen meanwhile.",
    "Nothing was added.": "Nothing was added.",
    "Episodes of another download are still being added.":
      "Episodes of another download are still being added.",
    "The version or its provider changed. Try again.":
      "The version or its provider changed. Try again.",
    "Retry failed": "Retry failed",
    "Open Downloads": "Open Downloads",
    OK: "OK",
  },
  {
    "nl-NL": {
      Downloads: "Downloads",
      "Downloads, {status}": "Downloads, {status}",
      Wait: "Wacht",
      "{name}, {progress} downloaded": "{name}, {progress} gedownload",
      "{count} queued": { one: "{count} in de wachtrij", other: "{count} in de wachtrij" },
      "{count} paused": { one: "{count} gepauzeerd", other: "{count} gepauzeerd" },
      "{count} failed, open Downloads to retry": {
        one: "{count} mislukt, open Downloads om opnieuw te proberen",
        other: "{count} mislukt, open Downloads om opnieuw te proberen",
      },
      Queue: "Wachtrij",
      "On this device": "Op dit apparaat",
      "{size} on this device": "{size} op dit apparaat",
      "{size} free": "{size} vrij",
      "A download continues in the background; the next starts once the app is open.":
        "Een download gaat op de achtergrond door; de volgende begint zodra de app open is.",
      "Nothing downloaded yet.": "Nog niets gedownload.",
      "Download a movie or an episode from its details.":
        "Download een film of aflevering vanuit de details.",
      "Couldn't read your downloads.": "Je downloads konden niet worden gelezen.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Je downloads zijn bewaard door een nieuwere versie van Mr. Streamer.",
      "Nothing was changed. Try again.": "Er is niets gewijzigd. Probeer het opnieuw.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Werk Mr. Streamer bij om ze te openen. Er is niets gewijzigd.",
      "Try again": "Opnieuw proberen",
      "Your downloads couldn't be read. Nothing was changed.":
        "Je downloads konden niet worden gelezen. Er is niets gewijzigd.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Je downloads zijn bewaard door een nieuwere versie van Mr. Streamer. Er is niets gewijzigd.",
      "Provider removed, copy kept": "Provider verwijderd, kopie bewaard",
      "season {season} episode {episode}": "seizoen {season} aflevering {episode}",
      "special {episode}": "special {episode}",
      None: "Geen",
      Unavailable: "Niet beschikbaar",
      Delete: "Verwijderen",
      Queued: "In de wachtrij",
      Waiting: "Wacht",
      "Waiting for playback": "Wacht op afspelen",
      "Waiting while {subscription} plays": "Wacht terwijl {subscription} speelt",
      Paused: "Gepauzeerd",
      Starting: "Starten",
      "started again": "opnieuw begonnen",
      "{received} of {size}": "{received} van {size}",
      Downloading: "Downloaden",
      "Downloading {percent}": "Downloaden {percent}",
      "Download failed": "Download mislukt",
      Downloaded: "Gedownload",
      "File missing": "Bestand ontbreekt",
      "Disk full. Free some space, then retry.":
        "Schijf vol. Maak wat ruimte vrij en probeer het opnieuw.",
      "Disk full. Free {size}, then retry.": "Schijf vol. Maak {size} vrij en probeer het opnieuw.",
      "The downloads folder can't be written. Retry, or check the disk.":
        "Er kan niet in de downloadmap worden geschreven. Probeer het opnieuw of controleer de schijf.",
      Download: "Downloaden",
      "Queued, download": "In de wachtrij, downloaden",
      "Waiting for playback, download": "Wacht op afspelen, downloaden",
      "Paused, download": "Gepauzeerd, downloaden",
      "Download failed, {reason}": "Download mislukt, {reason}",
      "File missing, download": "Bestand ontbreekt, downloaden",
      Pause: "Pauzeren",
      Resume: "Hervatten",
      "Move {name} up": "{name} omhoog",
      "Move {name} down": "{name} omlaag",
      "Cancel download": "Download annuleren",
      Retry: "Opnieuw",
      Remove: "Verwijderen",
      "Play offline": "Offline afspelen",
      "Delete download": "Download verwijderen",
      Cancel: "Annuleren",
      "Keep downloading": "Doorgaan met downloaden",
      "Cancel downloading {name}?": "Downloaden van {name} annuleren?",
      "Delete the {size} copy of {name}?": "De kopie van {size} van {name} verwijderen?",
      "Delete the copy of {name}?": "De kopie van {name} verwijderen?",
      "Couldn't download {name}": "{name} kon niet worden gedownload",
      "Couldn't remove {name}": "{name} kon niet worden verwijderd",
      "Couldn't pause {name}": "{name} kon niet worden gepauzeerd",
      "Couldn't resume {name}": "{name} kon niet worden hervat",
      "Couldn't move {name}": "{name} kon niet worden verplaatst",
      "Couldn't retry {name}": "{name} kon niet opnieuw worden geprobeerd",
      "This download stopped.": "Deze download is gestopt.",
      "You seem to be offline.": "Je lijkt offline te zijn.",
      "The download couldn't go on from where it stopped.":
        "De download kon niet verder waar hij was gestopt.",
      "The file arrived incomplete.": "Het bestand kwam onvolledig binnen.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "De gegevens van deze download zijn beschadigd, dus hij kan nog niet veilig worden verwijderd.",
      "This download's last result isn't written down yet.":
        "Het laatste resultaat van deze download is nog niet vastgelegd.",
      "Stop playing this copy first.": "Stop eerst met het afspelen van deze kopie.",
      "The old copy is still closing. Try again.":
        "De oude kopie wordt nog gesloten. Probeer het opnieuw.",
      "The pause couldn't be kept.": "De pauze kon niet worden bewaard.",
      "The download couldn't be resumed.": "De download kon niet worden hervat.",
      "The new order couldn't be kept.": "De nieuwe volgorde kon niet worden bewaard.",
      "{count} episodes": { one: "{count} aflevering", other: "{count} afleveringen" },
      "Whole series": "Hele serie",
      "{held} of {total} saved or queued": "{held} van {total} bewaard of in de wachtrij",
      "Adding {done} of {total}": "{done} van {total} toevoegen",
      "Cancel remaining": "De rest annuleren",
      "Download {name}?": "{name} downloaden?",
      "Download all of {name}?": "Alles van {name} downloaden?",
      "Download {episodes}": "{episodes} downloaden",
      "Download {remaining} and replace {count} missing": {
        one: "{remaining} downloaden en {count} ontbrekende vervangen",
        other: "{remaining} downloaden en {count} ontbrekende vervangen",
      },
      "Replace {count} missing files": {
        one: "{count} ontbrekend bestand vervangen",
        other: "{count} ontbrekende bestanden vervangen",
      },
      "{episodes} in {seasons} seasons.": "{episodes} in {seasons} seizoenen.",
      "{count} already saved or queued.": {
        one: "{count} al bewaard of in de wachtrij.",
        other: "{count} al bewaard of in de wachtrij.",
      },
      "{count} failed and will be retried.": {
        one: "{count} mislukt en wordt opnieuw geprobeerd.",
        other: "{count} mislukt en worden opnieuw geprobeerd.",
      },
      "{count} saved files are missing.": {
        one: "{count} bewaard bestand ontbreekt.",
        other: "{count} bewaarde bestanden ontbreken.",
      },
      "Size unavailable.": "Grootte onbekend.",
      "Uses the selected version.": "Gebruikt de gekozen versie.",
      "All {count} episodes are saved or queued.": {
        one: "{count} aflevering is bewaard of in de wachtrij.",
        other: "Alle {count} afleveringen zijn bewaard of in de wachtrij.",
      },
      "{count} queued.": {
        one: "{count} in de wachtrij gezet.",
        other: "{count} in de wachtrij gezet.",
      },
      "{count} retried.": {
        one: "{count} opnieuw geprobeerd.",
        other: "{count} opnieuw geprobeerd.",
      },
      "{count} replaced.": { one: "{count} vervangen.", other: "{count} vervangen." },
      "{count} changed meanwhile and stayed as they were.": {
        one: "{count} is intussen veranderd en bleef zoals hij was.",
        other: "{count} zijn intussen veranderd en bleven zoals ze waren.",
      },
      "{count} missing copies removed and not queued again.": {
        one: "{count} ontbrekende kopie verwijderd en niet opnieuw in de wachtrij gezet.",
        other: "{count} ontbrekende kopieën verwijderd en niet opnieuw in de wachtrij gezet.",
      },
      "{count} failed: {error}": {
        one: "{count} mislukt: {error}",
        other: "{count} mislukt: {error}",
      },
      "Cancelled before {episodes}.": "Geannuleerd vóór {episodes}.",
      "Stopped before {episodes}: the provider signed in anew or was removed.":
        "Gestopt vóór {episodes}: de provider is opnieuw ingelogd of verwijderd.",
      "Stopped before {episodes}: a version was chosen meanwhile.":
        "Gestopt vóór {episodes}: intussen is een versie gekozen.",
      "Nothing was added.": "Er is niets toegevoegd.",
      "Episodes of another download are still being added.":
        "Afleveringen van een andere download worden nog toegevoegd.",
      "The version or its provider changed. Try again.":
        "De versie of de provider is veranderd. Probeer het opnieuw.",
      "Retry failed": "Mislukte opnieuw proberen",
      "Open Downloads": "Downloads openen",
      OK: "OK",
    },
    "fr-FR": {
      Downloads: "Téléchargements",
      "Downloads, {status}": "Téléchargements, {status}",
      Wait: "Attente",
      "{name}, {progress} downloaded": "{name}, {progress} téléchargés",
      "{count} queued": { one: "{count} en file d'attente", other: "{count} en file d'attente" },
      "{count} paused": { one: "{count} en pause", other: "{count} en pause" },
      "{count} failed, open Downloads to retry": {
        one: "{count} en échec, ouvrez Téléchargements pour réessayer",
        other: "{count} en échec, ouvrez Téléchargements pour réessayer",
      },
      Queue: "File d'attente",
      "On this device": "Sur cet appareil",
      "{size} on this device": "{size} sur cet appareil",
      "{size} free": "{size} libres",
      "A download continues in the background; the next starts once the app is open.":
        "Un téléchargement continue en arrière-plan ; le suivant commence dès que l'app est ouverte.",
      "Nothing downloaded yet.": "Rien de téléchargé pour l'instant.",
      "Download a movie or an episode from its details.":
        "Téléchargez un film ou un épisode depuis sa fiche.",
      "Couldn't read your downloads.": "Impossible de lire vos téléchargements.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Vos téléchargements ont été enregistrés par une version plus récente de Mr. Streamer.",
      "Nothing was changed. Try again.": "Rien n’a été modifié. Réessayez.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Mettez à jour Mr. Streamer pour les ouvrir. Rien n’a été modifié.",
      "Try again": "Réessayer",
      "Your downloads couldn't be read. Nothing was changed.":
        "Impossible de lire vos téléchargements. Rien n’a été modifié.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Vos téléchargements ont été enregistrés par une version plus récente de Mr. Streamer. Rien n’a été modifié.",
      "Provider removed, copy kept": "Fournisseur supprimé, copie conservée",
      "season {season} episode {episode}": "saison {season} épisode {episode}",
      "special {episode}": "spécial {episode}",
      None: "Aucun",
      Unavailable: "Indisponible",
      Delete: "Supprimer",
      Queued: "En file d'attente",
      Waiting: "En attente",
      "Waiting for playback": "En attente de la lecture",
      "Waiting while {subscription} plays": "En attente pendant la lecture de {subscription}",
      Paused: "En pause",
      Starting: "Démarrage",
      "started again": "recommencé",
      "{received} of {size}": "{received} sur {size}",
      Downloading: "Téléchargement",
      "Downloading {percent}": "Téléchargement {percent}",
      "Download failed": "Échec du téléchargement",
      Downloaded: "Téléchargé",
      "File missing": "Fichier manquant",
      "Disk full. Free some space, then retry.":
        "Disque plein. Libérez de l'espace, puis réessayez.",
      "Disk full. Free {size}, then retry.": "Disque plein. Libérez {size}, puis réessayez.",
      "The downloads folder can't be written. Retry, or check the disk.":
        "Impossible d'écrire dans le dossier des téléchargements. Réessayez ou vérifiez le disque.",
      Download: "Télécharger",
      "Queued, download": "En file d'attente, télécharger",
      "Waiting for playback, download": "En attente de la lecture, télécharger",
      "Paused, download": "En pause, télécharger",
      "Download failed, {reason}": "Échec du téléchargement, {reason}",
      "File missing, download": "Fichier manquant, télécharger",
      Pause: "Mettre en pause",
      Resume: "Reprendre",
      "Move {name} up": "Monter {name}",
      "Move {name} down": "Descendre {name}",
      "Cancel download": "Annuler le téléchargement",
      Retry: "Réessayer",
      Remove: "Supprimer",
      "Play offline": "Lire hors ligne",
      "Delete download": "Supprimer le téléchargement",
      Cancel: "Annuler",
      "Keep downloading": "Continuer le téléchargement",
      "Cancel downloading {name}?": "Annuler le téléchargement de {name} ?",
      "Delete the {size} copy of {name}?": "Supprimer la copie de {size} de {name} ?",
      "Delete the copy of {name}?": "Supprimer la copie de {name} ?",
      "Couldn't download {name}": "Impossible de télécharger {name}",
      "Couldn't remove {name}": "Impossible de supprimer {name}",
      "Couldn't pause {name}": "Impossible de mettre {name} en pause",
      "Couldn't resume {name}": "Impossible de reprendre {name}",
      "Couldn't move {name}": "Impossible de déplacer {name}",
      "Couldn't retry {name}": "Impossible de réessayer {name}",
      "This download stopped.": "Ce téléchargement s'est arrêté.",
      "You seem to be offline.": "Vous semblez hors ligne.",
      "The download couldn't go on from where it stopped.":
        "Le téléchargement n'a pas pu reprendre là où il s'était arrêté.",
      "The file arrived incomplete.": "Le fichier est arrivé incomplet.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "Les données de ce téléchargement sont endommagées ; il ne peut pas encore être supprimé sans risque.",
      "This download's last result isn't written down yet.":
        "Le dernier résultat de ce téléchargement n'est pas encore enregistré.",
      "Stop playing this copy first.": "Arrêtez d'abord la lecture de cette copie.",
      "The old copy is still closing. Try again.": "L'ancienne copie se ferme encore. Réessayez.",
      "The pause couldn't be kept.": "La pause n'a pas pu être conservée.",
      "The download couldn't be resumed.": "Le téléchargement n'a pas pu reprendre.",
      "The new order couldn't be kept.": "Le nouvel ordre n'a pas pu être conservé.",
      "{count} episodes": { one: "{count} épisode", other: "{count} épisodes" },
      "Whole series": "Toute la série",
      "{held} of {total} saved or queued": "{held} sur {total} enregistrés ou en file d'attente",
      "Adding {done} of {total}": "Ajout de {done} sur {total}",
      "Cancel remaining": "Annuler le reste",
      "Download {name}?": "Télécharger {name} ?",
      "Download all of {name}?": "Tout télécharger de {name} ?",
      "Download {episodes}": "Télécharger {episodes}",
      "Download {remaining} and replace {count} missing": {
        one: "Télécharger {remaining} et remplacer {count} manquant",
        other: "Télécharger {remaining} et remplacer {count} manquants",
      },
      "Replace {count} missing files": {
        one: "Remplacer {count} fichier manquant",
        other: "Remplacer {count} fichiers manquants",
      },
      "{episodes} in {seasons} seasons.": "{episodes} sur {seasons} saisons.",
      "{count} already saved or queued.": {
        one: "{count} déjà enregistré ou en file d'attente.",
        other: "{count} déjà enregistrés ou en file d'attente.",
      },
      "{count} failed and will be retried.": {
        one: "{count} a échoué et sera réessayé.",
        other: "{count} ont échoué et seront réessayés.",
      },
      "{count} saved files are missing.": {
        one: "{count} fichier enregistré manque.",
        other: "{count} fichiers enregistrés manquent.",
      },
      "Size unavailable.": "Taille indisponible.",
      "Uses the selected version.": "Utilise la version sélectionnée.",
      "All {count} episodes are saved or queued.": {
        one: "{count} épisode est enregistré ou en file d'attente.",
        other: "Les {count} épisodes sont enregistrés ou en file d'attente.",
      },
      "{count} queued.": {
        one: "{count} mis en file d'attente.",
        other: "{count} mis en file d'attente.",
      },
      "{count} retried.": { one: "{count} réessayé.", other: "{count} réessayés." },
      "{count} replaced.": { one: "{count} remplacé.", other: "{count} remplacés." },
      "{count} changed meanwhile and stayed as they were.": {
        one: "{count} a changé entre-temps et est resté tel quel.",
        other: "{count} ont changé entre-temps et sont restés tels quels.",
      },
      "{count} missing copies removed and not queued again.": {
        one: "{count} copie manquante supprimée et pas remise en file d'attente.",
        other: "{count} copies manquantes supprimées et pas remises en file d'attente.",
      },
      "{count} failed: {error}": {
        one: "{count} en échec : {error}",
        other: "{count} en échec : {error}",
      },
      "Cancelled before {episodes}.": "Annulé avant {episodes}.",
      "Stopped before {episodes}: the provider signed in anew or was removed.":
        "Arrêté avant {episodes} : le fournisseur s'est reconnecté ou a été supprimé.",
      "Stopped before {episodes}: a version was chosen meanwhile.":
        "Arrêté avant {episodes} : une version a été choisie entre-temps.",
      "Nothing was added.": "Rien n'a été ajouté.",
      "Episodes of another download are still being added.":
        "Des épisodes d'un autre téléchargement sont encore en cours d'ajout.",
      "The version or its provider changed. Try again.":
        "La version ou son fournisseur a changé. Réessayez.",
      "Retry failed": "Réessayer les échecs",
      "Open Downloads": "Ouvrir les téléchargements",
      OK: "OK",
    },
    "de-DE": {
      Downloads: "Downloads",
      "Downloads, {status}": "Downloads, {status}",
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
      Queue: "Warteschlange",
      "On this device": "Auf diesem Gerät",
      "{size} on this device": "{size} auf diesem Gerät",
      "{size} free": "{size} frei",
      "A download continues in the background; the next starts once the app is open.":
        "Ein Download läuft im Hintergrund weiter; der nächste beginnt, sobald die App geöffnet ist.",
      "Nothing downloaded yet.": "Noch nichts heruntergeladen.",
      "Download a movie or an episode from its details.":
        "Lade einen Film oder eine Folge aus den Details herunter.",
      "Couldn't read your downloads.": "Deine Downloads konnten nicht gelesen werden.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Deine Downloads wurden von einer neueren Version von Mr. Streamer gespeichert.",
      "Nothing was changed. Try again.": "Es wurde nichts geändert. Versuch es erneut.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Aktualisiere Mr. Streamer, um sie zu öffnen. Es wurde nichts geändert.",
      "Try again": "Erneut versuchen",
      "Your downloads couldn't be read. Nothing was changed.":
        "Deine Downloads konnten nicht gelesen werden. Es wurde nichts geändert.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Deine Downloads wurden von einer neueren Version von Mr. Streamer gespeichert. Es wurde nichts geändert.",
      "Provider removed, copy kept": "Anbieter entfernt, Kopie behalten",
      "season {season} episode {episode}": "Staffel {season} Folge {episode}",
      "special {episode}": "Special {episode}",
      None: "Keine",
      Unavailable: "Nicht verfügbar",
      Delete: "Löschen",
      Queued: "In der Warteschlange",
      Waiting: "Wartet",
      "Waiting for playback": "Wartet auf Wiedergabe",
      "Waiting while {subscription} plays": "Wartet, während {subscription} spielt",
      Paused: "Pausiert",
      Starting: "Startet",
      "started again": "neu begonnen",
      "{received} of {size}": "{received} von {size}",
      Downloading: "Wird geladen",
      "Downloading {percent}": "Download läuft {percent}",
      "Download failed": "Download fehlgeschlagen",
      Downloaded: "Heruntergeladen",
      "File missing": "Datei fehlt",
      "Disk full. Free some space, then retry.":
        "Speicher voll. Gib etwas Platz frei und versuch es erneut.",
      "Disk full. Free {size}, then retry.":
        "Speicher voll. Gib {size} frei und versuch es erneut.",
      "The downloads folder can't be written. Retry, or check the disk.":
        "In den Download-Ordner kann nicht geschrieben werden. Versuch es erneut oder prüfe den Speicher.",
      Download: "Herunterladen",
      "Queued, download": "In der Warteschlange, herunterladen",
      "Waiting for playback, download": "Wartet auf Wiedergabe, herunterladen",
      "Paused, download": "Pausiert, herunterladen",
      "Download failed, {reason}": "Download fehlgeschlagen, {reason}",
      "File missing, download": "Datei fehlt, herunterladen",
      Pause: "Pausieren",
      Resume: "Fortsetzen",
      "Move {name} up": "{name} nach oben",
      "Move {name} down": "{name} nach unten",
      "Cancel download": "Download abbrechen",
      Retry: "Erneut versuchen",
      Remove: "Entfernen",
      "Play offline": "Offline abspielen",
      "Delete download": "Download löschen",
      Cancel: "Abbrechen",
      "Keep downloading": "Weiter herunterladen",
      "Cancel downloading {name}?": "Download von {name} abbrechen?",
      "Delete the {size} copy of {name}?": "Die {size} große Kopie von {name} löschen?",
      "Delete the copy of {name}?": "Die Kopie von {name} löschen?",
      "Couldn't download {name}": "{name} konnte nicht heruntergeladen werden",
      "Couldn't remove {name}": "{name} konnte nicht entfernt werden",
      "Couldn't pause {name}": "{name} konnte nicht pausiert werden",
      "Couldn't resume {name}": "{name} konnte nicht fortgesetzt werden",
      "Couldn't move {name}": "{name} konnte nicht verschoben werden",
      "Couldn't retry {name}": "{name} konnte nicht erneut versucht werden",
      "This download stopped.": "Dieser Download wurde angehalten.",
      "You seem to be offline.": "Du scheinst offline zu sein.",
      "The download couldn't go on from where it stopped.":
        "Der Download konnte nicht dort weitermachen, wo er aufgehört hat.",
      "The file arrived incomplete.": "Die Datei kam unvollständig an.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "Der Eintrag dieses Downloads ist beschädigt, daher kann er noch nicht sicher entfernt werden.",
      "This download's last result isn't written down yet.":
        "Das letzte Ergebnis dieses Downloads ist noch nicht gespeichert.",
      "Stop playing this copy first.": "Beende zuerst die Wiedergabe dieser Kopie.",
      "The old copy is still closing. Try again.":
        "Die alte Kopie wird noch geschlossen. Versuch es erneut.",
      "The pause couldn't be kept.": "Die Pause konnte nicht gespeichert werden.",
      "The download couldn't be resumed.": "Der Download konnte nicht fortgesetzt werden.",
      "The new order couldn't be kept.": "Die neue Reihenfolge konnte nicht gespeichert werden.",
      "{count} episodes": { one: "{count} Folge", other: "{count} Folgen" },
      "Whole series": "Ganze Serie",
      "{held} of {total} saved or queued": "{held} von {total} gespeichert oder eingereiht",
      "Adding {done} of {total}": "{done} von {total} wird hinzugefügt",
      "Cancel remaining": "Rest abbrechen",
      "Download {name}?": "{name} herunterladen?",
      "Download all of {name}?": "Alles von {name} herunterladen?",
      "Download {episodes}": "{episodes} herunterladen",
      "Download {remaining} and replace {count} missing": {
        one: "{remaining} herunterladen und {count} fehlende ersetzen",
        other: "{remaining} herunterladen und {count} fehlende ersetzen",
      },
      "Replace {count} missing files": {
        one: "{count} fehlende Datei ersetzen",
        other: "{count} fehlende Dateien ersetzen",
      },
      "{episodes} in {seasons} seasons.": "{episodes} in {seasons} Staffeln.",
      "{count} already saved or queued.": {
        one: "{count} bereits gespeichert oder eingereiht.",
        other: "{count} bereits gespeichert oder eingereiht.",
      },
      "{count} failed and will be retried.": {
        one: "{count} fehlgeschlagen, wird erneut versucht.",
        other: "{count} fehlgeschlagen, werden erneut versucht.",
      },
      "{count} saved files are missing.": {
        one: "{count} gespeicherte Datei fehlt.",
        other: "{count} gespeicherte Dateien fehlen.",
      },
      "Size unavailable.": "Größe nicht verfügbar.",
      "Uses the selected version.": "Verwendet die gewählte Version.",
      "All {count} episodes are saved or queued.": {
        one: "{count} Folge ist gespeichert oder eingereiht.",
        other: "Alle {count} Folgen sind gespeichert oder eingereiht.",
      },
      "{count} queued.": { one: "{count} eingereiht.", other: "{count} eingereiht." },
      "{count} retried.": { one: "{count} erneut versucht.", other: "{count} erneut versucht." },
      "{count} replaced.": { one: "{count} ersetzt.", other: "{count} ersetzt." },
      "{count} changed meanwhile and stayed as they were.": {
        one: "{count} hat sich inzwischen geändert und blieb unverändert.",
        other: "{count} haben sich inzwischen geändert und blieben unverändert.",
      },
      "{count} missing copies removed and not queued again.": {
        one: "{count} fehlende Kopie entfernt und nicht erneut eingereiht.",
        other: "{count} fehlende Kopien entfernt und nicht erneut eingereiht.",
      },
      "{count} failed: {error}": {
        one: "{count} fehlgeschlagen: {error}",
        other: "{count} fehlgeschlagen: {error}",
      },
      "Cancelled before {episodes}.": "Vor {episodes} abgebrochen.",
      "Stopped before {episodes}: the provider signed in anew or was removed.":
        "Vor {episodes} angehalten: Der Anbieter hat sich neu angemeldet oder wurde entfernt.",
      "Stopped before {episodes}: a version was chosen meanwhile.":
        "Vor {episodes} angehalten: Inzwischen wurde eine Version gewählt.",
      "Nothing was added.": "Es wurde nichts hinzugefügt.",
      "Episodes of another download are still being added.":
        "Folgen eines anderen Downloads werden noch hinzugefügt.",
      "The version or its provider changed. Try again.":
        "Die Version oder ihr Anbieter hat sich geändert. Versuch es erneut.",
      "Retry failed": "Fehlgeschlagene erneut versuchen",
      "Open Downloads": "Downloads öffnen",
      OK: "OK",
    },
    "es-ES": {
      Downloads: "Descargas",
      "Downloads, {status}": "Descargas, {status}",
      Wait: "Espera",
      "{name}, {progress} downloaded": "{name}, {progress} descargado",
      "{count} queued": { one: "{count} en cola", other: "{count} en cola" },
      "{count} paused": { one: "{count} en pausa", other: "{count} en pausa" },
      "{count} failed, open Downloads to retry": {
        one: "{count} fallida, abre Descargas para reintentar",
        other: "{count} fallidas, abre Descargas para reintentar",
      },
      Queue: "Cola",
      "On this device": "En este dispositivo",
      "{size} on this device": "{size} en este dispositivo",
      "{size} free": "{size} libres",
      "A download continues in the background; the next starts once the app is open.":
        "Una descarga sigue en segundo plano; la siguiente empieza cuando la app está abierta.",
      "Nothing downloaded yet.": "Aún no has descargado nada.",
      "Download a movie or an episode from its details.":
        "Descarga una película o un episodio desde su ficha.",
      "Couldn't read your downloads.": "No se pudieron leer tus descargas.",
      "Your downloads were saved by a newer version of Mr. Streamer.":
        "Tus descargas las guardó una versión más reciente de Mr. Streamer.",
      "Nothing was changed. Try again.": "No se ha cambiado nada. Vuelve a intentarlo.",
      "Update Mr. Streamer to open them. Nothing was changed.":
        "Actualiza Mr. Streamer para abrirlas. No se ha cambiado nada.",
      "Try again": "Reintentar",
      "Your downloads couldn't be read. Nothing was changed.":
        "No se pudieron leer tus descargas. No se ha cambiado nada.",
      "Your downloads were saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Tus descargas las guardó una versión más reciente de Mr. Streamer. No se ha cambiado nada.",
      "Provider removed, copy kept": "Proveedor quitado, copia conservada",
      "season {season} episode {episode}": "temporada {season} episodio {episode}",
      "special {episode}": "especial {episode}",
      None: "Ninguna",
      Unavailable: "No disponible",
      Delete: "Eliminar",
      Queued: "En cola",
      Waiting: "En espera",
      "Waiting for playback": "Esperando a la reproducción",
      "Waiting while {subscription} plays": "Esperando mientras {subscription} reproduce",
      Paused: "En pausa",
      Starting: "Empezando",
      "started again": "empezada de nuevo",
      "{received} of {size}": "{received} de {size}",
      Downloading: "Descargando",
      "Downloading {percent}": "Descargando {percent}",
      "Download failed": "Descarga fallida",
      Downloaded: "Descargado",
      "File missing": "Falta el archivo",
      "Disk full. Free some space, then retry.":
        "Disco lleno. Libera algo de espacio y vuelve a intentarlo.",
      "Disk full. Free {size}, then retry.": "Disco lleno. Libera {size} y vuelve a intentarlo.",
      "The downloads folder can't be written. Retry, or check the disk.":
        "No se puede escribir en la carpeta de descargas. Reinténtalo o revisa el disco.",
      Download: "Descargar",
      "Queued, download": "En cola, descargar",
      "Waiting for playback, download": "Esperando a la reproducción, descargar",
      "Paused, download": "En pausa, descargar",
      "Download failed, {reason}": "Descarga fallida, {reason}",
      "File missing, download": "Falta el archivo, descargar",
      Pause: "Pausar",
      Resume: "Reanudar",
      "Move {name} up": "Subir {name}",
      "Move {name} down": "Bajar {name}",
      "Cancel download": "Cancelar descarga",
      Retry: "Reintentar",
      Remove: "Quitar",
      "Play offline": "Reproducir sin conexión",
      "Delete download": "Eliminar descarga",
      Cancel: "Cancelar",
      "Keep downloading": "Seguir descargando",
      "Cancel downloading {name}?": "¿Cancelar la descarga de {name}?",
      "Delete the {size} copy of {name}?": "¿Eliminar la copia de {size} de {name}?",
      "Delete the copy of {name}?": "¿Eliminar la copia de {name}?",
      "Couldn't download {name}": "No se pudo descargar {name}",
      "Couldn't remove {name}": "No se pudo quitar {name}",
      "Couldn't pause {name}": "No se pudo pausar {name}",
      "Couldn't resume {name}": "No se pudo reanudar {name}",
      "Couldn't move {name}": "No se pudo mover {name}",
      "Couldn't retry {name}": "No se pudo reintentar {name}",
      "This download stopped.": "Esta descarga se detuvo.",
      "You seem to be offline.": "Parece que no tienes conexión.",
      "The download couldn't go on from where it stopped.":
        "La descarga no pudo seguir desde donde se detuvo.",
      "The file arrived incomplete.": "El archivo llegó incompleto.",
      "This download's record is damaged, so it can't be removed safely yet.":
        "El registro de esta descarga está dañado, así que aún no se puede quitar con seguridad.",
      "This download's last result isn't written down yet.":
        "El último resultado de esta descarga aún no está guardado.",
      "Stop playing this copy first.": "Deja primero de reproducir esta copia.",
      "The old copy is still closing. Try again.":
        "La copia anterior aún se está cerrando. Inténtalo de nuevo.",
      "The pause couldn't be kept.": "No se pudo mantener la pausa.",
      "The download couldn't be resumed.": "No se pudo reanudar la descarga.",
      "The new order couldn't be kept.": "No se pudo mantener el nuevo orden.",
      "{count} episodes": { one: "{count} episodio", other: "{count} episodios" },
      "Whole series": "Toda la serie",
      "{held} of {total} saved or queued": "{held} de {total} guardados o en cola",
      "Adding {done} of {total}": "Añadiendo {done} de {total}",
      "Cancel remaining": "Cancelar el resto",
      "Download {name}?": "¿Descargar {name}?",
      "Download all of {name}?": "¿Descargar todo {name}?",
      "Download {episodes}": "Descargar {episodes}",
      "Download {remaining} and replace {count} missing": {
        one: "Descargar {remaining} y reemplazar {count} que falta",
        other: "Descargar {remaining} y reemplazar {count} que faltan",
      },
      "Replace {count} missing files": {
        one: "Reemplazar {count} archivo que falta",
        other: "Reemplazar {count} archivos que faltan",
      },
      "{episodes} in {seasons} seasons.": "{episodes} en {seasons} temporadas.",
      "{count} already saved or queued.": {
        one: "{count} ya guardado o en cola.",
        other: "{count} ya guardados o en cola.",
      },
      "{count} failed and will be retried.": {
        one: "{count} falló y se reintentará.",
        other: "{count} fallaron y se reintentarán.",
      },
      "{count} saved files are missing.": {
        one: "Falta {count} archivo guardado.",
        other: "Faltan {count} archivos guardados.",
      },
      "Size unavailable.": "Tamaño no disponible.",
      "Uses the selected version.": "Usa la versión seleccionada.",
      "All {count} episodes are saved or queued.": {
        one: "{count} episodio está guardado o en cola.",
        other: "Los {count} episodios están guardados o en cola.",
      },
      "{count} queued.": { one: "{count} en cola.", other: "{count} en cola." },
      "{count} retried.": { one: "{count} reintentado.", other: "{count} reintentados." },
      "{count} replaced.": { one: "{count} reemplazado.", other: "{count} reemplazados." },
      "{count} changed meanwhile and stayed as they were.": {
        one: "{count} cambió entretanto y se quedó como estaba.",
        other: "{count} cambiaron entretanto y se quedaron como estaban.",
      },
      "{count} missing copies removed and not queued again.": {
        one: "{count} copia que faltaba quitada y no puesta de nuevo en cola.",
        other: "{count} copias que faltaban quitadas y no puestas de nuevo en cola.",
      },
      "{count} failed: {error}": {
        one: "{count} fallido: {error}",
        other: "{count} fallidos: {error}",
      },
      "Cancelled before {episodes}.": "Cancelado antes de {episodes}.",
      "Stopped before {episodes}: the provider signed in anew or was removed.":
        "Detenido antes de {episodes}: el proveedor inició sesión de nuevo o se quitó.",
      "Stopped before {episodes}: a version was chosen meanwhile.":
        "Detenido antes de {episodes}: entretanto se eligió una versión.",
      "Nothing was added.": "No se añadió nada.",
      "Episodes of another download are still being added.":
        "Todavía se están añadiendo episodios de otra descarga.",
      "The version or its provider changed. Try again.":
        "La versión o su proveedor cambió. Inténtalo de nuevo.",
      "Retry failed": "Reintentar las fallidas",
      "Open Downloads": "Abrir descargas",
      OK: "Aceptar",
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
