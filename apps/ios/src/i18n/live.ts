import type { AppError } from "@mrstreamer/contracts/errors";
import { fullCatalogue } from "@mrstreamer/mobile/language";

/**
 * Live: its tab, Find countries or categories, Favourites, the viewer's lists, the Guide grid,
 * a channel's Schedule, a programme, Reminders and the notification a reminder shows. Channel
 * rows and shelf headings (ui.tsx, titles-ui.tsx) say theirs here too. Channel, programme,
 * provider, country, category and list names come from the provider or the viewer, never from here.
 */
export const t = fullCatalogue(
  {
    // The Live tab.
    "Choose a channel's Schedule": "Choose a channel's Schedule",
    "Back to Guide": "Back to Guide",
    "No live channels": "No live channels",
    "{provider} lists no live channels.": "{provider} lists no live channels.",
    "Your providers list no live channels.": "Your providers list no live channels.",
    All: "All",
    "More in Schedule": "More in Schedule",
    "Schedule for {channel}": "Schedule for {channel}",
    shown: "shown",
    now: "now",
    "Last watched": "Last watched",
    Recent: "Recent",
    "Play {channel}": "Play {channel}",
    "Lists the countries": "Lists the countries",
    "Clear {name}": "Clear {name}",
    // How the channel playing stands (playback.ts's `channelStatus`).
    Connecting: "Connecting",
    // A channel's row and a shelf's heading.
    favourite: "favourite",
    "{name}, all {total}": "{name}, all {total}",
    // Find countries or categories.
    "Channels are still loading.": "Channels are still loading.",
    "Channels from {providers} are still loading.": "Channels from {providers} are still loading.",
    "Enter the password for {providers} in Settings.":
      "Enter the password for {providers} in Settings.",
    Countries: "Countries",
    "The providers that loaded list no channels.": "The providers that loaded list no channels.",
    "{count} channels": { one: "{count} channel", other: "{count} channels" },
    // Favourites.
    "Saved from {provider}: {why}": "Saved from {provider}: {why}",
    "password needed in Settings": "password needed in Settings",
    "Favourites changed": "Favourites changed",
    "Nothing was moved. They changed while you arranged them: edit them as they are now.":
      "Nothing was moved. They changed while you arranged them: edit them as they are now.",
    "The order wasn't saved": "The order wasn't saved",
    "Nothing was moved: the list was closed.": "Nothing was moved: the list was closed.",
    "Couldn't save the order": "Couldn't save the order",
    "Couldn't add {name}": "Couldn't add {name}",
    "Couldn't remove {name}": "Couldn't remove {name}",
    "Its provider no longer lists it. Nothing was changed.":
      "Its provider no longer lists it. Nothing was changed.",
    "Its provider lists it as more than one channel now. Nothing was changed: star the one you want.":
      "Its provider lists it as more than one channel now. Nothing was changed: star the one you want.",
    "Its provider was removed. Nothing was changed.":
      "Its provider was removed. Nothing was changed.",
    Edit: "Edit",
    "Couldn't read your viewing history.": "Couldn't read your viewing history.",
    "Your viewing history was saved by a newer version of Mr. Streamer.":
      "Your viewing history was saved by a newer version of Mr. Streamer.",
    "Your viewing history couldn't be read. Nothing was changed.":
      "Your viewing history couldn't be read. Nothing was changed.",
    "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.",
    "Nothing was changed. Try again.": "Nothing was changed. Try again.",
    "Update Mr. Streamer to open it. Nothing was changed.":
      "Update Mr. Streamer to open it. Nothing was changed.",
    // The viewer's lists.
    "It was deleted.": "It was deleted.",
    "Its provider no longer lists the channel.": "Its provider no longer lists the channel.",
    "{count} kept for removed providers": {
      one: "{count} kept for a removed provider",
      other: "{count} kept for removed providers",
    },
    "{name} didn't play": "{name} didn't play",
    "{list} changed meanwhile: choose it again as it shows now.":
      "{list} changed meanwhile: choose it again as it shows now.",
    "{name} wasn't saved": "{name} wasn't saved",
    Remove: "Remove",
    // The Guide, a Schedule and a programme.
    Today: "Today",
    "Next {time} · {title}": "Next {time} · {title}",
    "Loading…": "Loading…",
    "Back to Schedule": "Back to Schedule",
    "catch-up": "catch-up",
    // A reminder row's swipe, which takes the reminder out.
    "reminder.cancel": "Cancel",
    "Play {title} from start": "Play {title} from start",
    "Notifications are off for Mr. Streamer, so no reminder was set.":
      "Notifications are off for Mr. Streamer, so no reminder was set.",
    "Open iOS Settings": "Open iOS Settings",
    "iOS holds 64 reminders. Cancel one to set another.":
      "iOS holds 64 reminders. Cancel one to set another.",
    // Reminders.
    "iOS won't show these until you turn them on.": "iOS won't show these until you turn them on.",
    "No reminders yet.": "No reminders yet.",
    "iOS notifies you as each one starts. A reminder never records or plays.":
      "iOS notifies you as each one starts. A reminder never records or plays.",
    "Not scheduled by iOS · won't notify": "Not scheduled by iOS · won't notify",
    "Starting now on {channel}": "Starting now on {channel}",
  },
  {
    "nl-NL": {
      "Choose a channel's Schedule": "Kies het zendschema van een zender",
      "Back to Guide": "Terug naar gids",
      "No live channels": "Geen livezenders",
      "{provider} lists no live channels.": "{provider} heeft geen livezenders.",
      "Your providers list no live channels.": "Je providers hebben geen livezenders.",
      All: "Alle",
      "More in Schedule": "Meer in zendschema",
      "Schedule for {channel}": "Zendschema van {channel}",
      shown: "getoond",
      now: "nu",
      "Last watched": "Laatst bekeken",
      Recent: "Recent",
      "Play {channel}": "{channel} afspelen",
      "Lists the countries": "Toont de landen",
      "Clear {name}": "{name} wissen",
      Connecting: "Verbinden",
      favourite: "favoriet",
      "{name}, all {total}": "{name}, alle {total}",
      "Channels are still loading.": "Zenders worden nog geladen.",
      "Channels from {providers} are still loading.": "Zenders van {providers} worden nog geladen.",
      "Enter the password for {providers} in Settings.":
        "Voer in Instellingen het wachtwoord voor {providers} in.",
      Countries: "Landen",
      "The providers that loaded list no channels.":
        "De providers die zijn geladen hebben geen zenders.",
      "{count} channels": { one: "{count} zender", other: "{count} zenders" },
      "Saved from {provider}: {why}": "Bewaard van {provider}: {why}",
      "password needed in Settings": "wachtwoord nodig in Instellingen",
      "Favourites changed": "Favorieten gewijzigd",
      "Nothing was moved. They changed while you arranged them: edit them as they are now.":
        "Er is niets verplaatst. Ze zijn gewijzigd terwijl je ze ordende: bewerk ze zoals ze nu zijn.",
      "The order wasn't saved": "De volgorde is niet bewaard",
      "Nothing was moved: the list was closed.": "Er is niets verplaatst: de lijst was gesloten.",
      "Couldn't save the order": "De volgorde kon niet worden bewaard",
      "Couldn't add {name}": "{name} kon niet worden toegevoegd",
      "Couldn't remove {name}": "{name} kon niet worden verwijderd",
      "Its provider no longer lists it. Nothing was changed.":
        "De provider heeft de zender niet meer. Er is niets gewijzigd.",
      "Its provider lists it as more than one channel now. Nothing was changed: star the one you want.":
        "De provider toont de zender nu als meer dan één zender. Er is niets gewijzigd: geef de gewenste zender een ster.",
      "Its provider was removed. Nothing was changed.":
        "De provider is verwijderd. Er is niets gewijzigd.",
      Edit: "Bewerken",
      "Couldn't read your viewing history.": "Je kijkgeschiedenis kon niet worden gelezen.",
      "Your viewing history was saved by a newer version of Mr. Streamer.":
        "Je kijkgeschiedenis is bewaard door een nieuwere versie van Mr. Streamer.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "Je kijkgeschiedenis kon niet worden gelezen. Er is niets gewijzigd.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Je kijkgeschiedenis is bewaard door een nieuwere versie van Mr. Streamer. Er is niets gewijzigd.",
      "Nothing was changed. Try again.": "Er is niets gewijzigd. Probeer het opnieuw.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Werk Mr. Streamer bij om dit te openen. Er is niets gewijzigd.",
      "It was deleted.": "Hij is verwijderd.",
      "Its provider no longer lists the channel.": "De provider heeft de zender niet meer.",
      "{count} kept for removed providers": {
        one: "{count} bewaard voor een verwijderde provider",
        other: "{count} bewaard voor verwijderde providers",
      },
      "{name} didn't play": "{name} is niet afgespeeld",
      "{list} changed meanwhile: choose it again as it shows now.":
        "{list} is intussen gewijzigd: kies hem opnieuw zoals hij nu is.",
      "{name} wasn't saved": "{name} is niet bewaard",
      Remove: "Verwijderen",
      Today: "Vandaag",
      "Next {time} · {title}": "Hierna {time} · {title}",
      "Loading…": "Laden…",
      "Back to Schedule": "Terug naar zendschema",
      "catch-up": "terugkijken",
      "reminder.cancel": "Annuleren",
      "Play {title} from start": "{title} vanaf het begin afspelen",
      "Notifications are off for Mr. Streamer, so no reminder was set.":
        "Meldingen staan uit voor Mr. Streamer, dus er is geen herinnering ingesteld.",
      "Open iOS Settings": "iOS-instellingen openen",
      "iOS holds 64 reminders. Cancel one to set another.":
        "iOS bewaart 64 herinneringen. Annuleer er een om een andere in te stellen.",
      "iOS won't show these until you turn them on.": "iOS toont deze pas als je meldingen aanzet.",
      "No reminders yet.": "Nog geen herinneringen.",
      "iOS notifies you as each one starts. A reminder never records or plays.":
        "iOS meldt elk programma als het begint. Een herinnering neemt nooit op en speelt nooit af.",
      "Not scheduled by iOS · won't notify": "Niet ingepland door iOS · geen melding",
      "Starting now on {channel}": "Begint nu op {channel}",
    },
    "fr-FR": {
      "Choose a channel's Schedule": "Choisissez le programme d’une chaîne",
      "Back to Guide": "Retour au guide",
      "No live channels": "Aucune chaîne en direct",
      "{provider} lists no live channels.": "{provider} ne propose aucune chaîne en direct.",
      "Your providers list no live channels.":
        "Vos fournisseurs ne proposent aucune chaîne en direct.",
      All: "Toutes",
      "More in Schedule": "Suite dans le programme",
      "Schedule for {channel}": "Programme de {channel}",
      shown: "affiché",
      now: "en cours",
      "Last watched": "Regardée en dernier",
      Recent: "Récentes",
      "Play {channel}": "Lire {channel}",
      "Lists the countries": "Affiche les pays",
      "Clear {name}": "Effacer {name}",
      Connecting: "Connexion",
      favourite: "favori",
      "{name}, all {total}": "{name}, tout voir ({total})",
      "Channels are still loading.": "Les chaînes sont en cours de chargement.",
      "Channels from {providers} are still loading.":
        "Les chaînes de {providers} sont en cours de chargement.",
      "Enter the password for {providers} in Settings.":
        "Saisissez le mot de passe de {providers} dans Réglages.",
      Countries: "Pays",
      "The providers that loaded list no channels.":
        "Les fournisseurs chargés ne proposent aucune chaîne.",
      "{count} channels": {
        one: "{count} chaîne",
        many: "{count} de chaînes",
        other: "{count} chaînes",
      },
      "Saved from {provider}: {why}": "Enregistrées de {provider} : {why}",
      "password needed in Settings": "mot de passe requis dans Réglages",
      "Favourites changed": "Les favoris ont changé",
      "Nothing was moved. They changed while you arranged them: edit them as they are now.":
        "Rien n’a été déplacé. Ils ont changé pendant que vous les organisiez : modifiez-les tels qu’ils sont maintenant.",
      "The order wasn't saved": "L’ordre n’a pas été enregistré",
      "Nothing was moved: the list was closed.": "Rien n’a été déplacé : la liste a été fermée.",
      "Couldn't save the order": "Impossible d’enregistrer l’ordre",
      "Couldn't add {name}": "Impossible d’ajouter {name}",
      "Couldn't remove {name}": "Impossible de retirer {name}",
      "Its provider no longer lists it. Nothing was changed.":
        "Son fournisseur ne la propose plus. Rien n’a été modifié.",
      "Its provider lists it as more than one channel now. Nothing was changed: star the one you want.":
        "Son fournisseur la propose désormais comme plusieurs chaînes. Rien n’a été modifié : ajoutez une étoile à celle que vous voulez.",
      "Its provider was removed. Nothing was changed.":
        "Son fournisseur a été supprimé. Rien n’a été modifié.",
      Edit: "Modifier",
      "Couldn't read your viewing history.": "Impossible de lire votre historique de visionnage.",
      "Your viewing history was saved by a newer version of Mr. Streamer.":
        "Votre historique de visionnage a été enregistré par une version plus récente de Mr. Streamer.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "Impossible de lire votre historique de visionnage. Rien n’a été modifié.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Votre historique de visionnage a été enregistré par une version plus récente de Mr. Streamer. Rien n’a été modifié.",
      "Nothing was changed. Try again.": "Rien n’a été modifié. Réessayez.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Mettez à jour Mr. Streamer pour l’ouvrir. Rien n’a été modifié.",
      "It was deleted.": "Elle a été supprimée.",
      "Its provider no longer lists the channel.": "Son fournisseur ne propose plus la chaîne.",
      "{count} kept for removed providers": {
        one: "{count} conservée pour un fournisseur supprimé",
        many: "{count} de conservées pour des fournisseurs supprimés",
        other: "{count} conservées pour des fournisseurs supprimés",
      },
      "{name} didn't play": "{name} n’a pas été lue",
      "{list} changed meanwhile: choose it again as it shows now.":
        "{list} a changé entre-temps : choisissez-la à nouveau telle qu’elle est maintenant.",
      "{name} wasn't saved": "{name} n’a pas été enregistrée",
      Remove: "Retirer",
      Today: "Aujourd’hui",
      "Next {time} · {title}": "Ensuite {time} · {title}",
      "Loading…": "Chargement…",
      "Back to Schedule": "Retour au programme",
      "catch-up": "replay",
      "reminder.cancel": "Annuler",
      "Play {title} from start": "Lire {title} depuis le début",
      "Notifications are off for Mr. Streamer, so no reminder was set.":
        "Les notifications sont désactivées pour Mr. Streamer : aucun rappel n’a été programmé.",
      "Open iOS Settings": "Ouvrir les Réglages iOS",
      "iOS holds 64 reminders. Cancel one to set another.":
        "iOS conserve 64 rappels. Annulez-en un pour en programmer un autre.",
      "iOS won't show these until you turn them on.":
        "iOS ne les affichera pas tant que vous ne les aurez pas activées.",
      "No reminders yet.": "Aucun rappel pour l’instant.",
      "iOS notifies you as each one starts. A reminder never records or plays.":
        "iOS vous avertit au début de chaque émission. Un rappel n’enregistre et ne lit jamais rien.",
      "Not scheduled by iOS · won't notify": "Non programmé par iOS · pas de notification",
      "Starting now on {channel}": "Commence maintenant sur {channel}",
    },
    "de-DE": {
      "Choose a channel's Schedule": "Wähle das Programm eines Senders",
      "Back to Guide": "Zurück zum Programmführer",
      "No live channels": "Keine Livesender",
      "{provider} lists no live channels.": "{provider} führt keine Livesender.",
      "Your providers list no live channels.": "Deine Anbieter führen keine Livesender.",
      All: "Alle",
      "More in Schedule": "Mehr im Programm",
      "Schedule for {channel}": "Programm von {channel}",
      shown: "angezeigt",
      now: "läuft",
      "Last watched": "Zuletzt gesehen",
      Recent: "Kürzlich",
      "Play {channel}": "{channel} abspielen",
      "Lists the countries": "Zeigt die Länder",
      "Clear {name}": "{name} entfernen",
      Connecting: "Verbindet",
      favourite: "Favorit",
      "{name}, all {total}": "{name}, alle {total}",
      "Channels are still loading.": "Sender werden noch geladen.",
      "Channels from {providers} are still loading.": "Sender von {providers} werden noch geladen.",
      "Enter the password for {providers} in Settings.":
        "Gib in den Einstellungen das Passwort für {providers} ein.",
      Countries: "Länder",
      "The providers that loaded list no channels.": "Die geladenen Anbieter führen keine Sender.",
      "{count} channels": { one: "{count} Sender", other: "{count} Sender" },
      "Saved from {provider}: {why}": "Gespeichert von {provider}: {why}",
      "password needed in Settings": "Passwort in den Einstellungen nötig",
      "Favourites changed": "Favoriten geändert",
      "Nothing was moved. They changed while you arranged them: edit them as they are now.":
        "Nichts wurde verschoben. Sie haben sich geändert, während du sie angeordnet hast: Bearbeite sie so, wie sie jetzt sind.",
      "The order wasn't saved": "Die Reihenfolge wurde nicht gespeichert",
      "Nothing was moved: the list was closed.":
        "Nichts wurde verschoben: Die Liste wurde geschlossen.",
      "Couldn't save the order": "Die Reihenfolge konnte nicht gespeichert werden",
      "Couldn't add {name}": "{name} konnte nicht hinzugefügt werden",
      "Couldn't remove {name}": "{name} konnte nicht entfernt werden",
      "Its provider no longer lists it. Nothing was changed.":
        "Sein Anbieter führt ihn nicht mehr. Es wurde nichts geändert.",
      "Its provider lists it as more than one channel now. Nothing was changed: star the one you want.":
        "Sein Anbieter führt ihn jetzt als mehrere Sender. Es wurde nichts geändert: Markiere den gewünschten Sender mit einem Stern.",
      "Its provider was removed. Nothing was changed.":
        "Sein Anbieter wurde entfernt. Es wurde nichts geändert.",
      Edit: "Bearbeiten",
      "Couldn't read your viewing history.": "Dein Wiedergabeverlauf konnte nicht gelesen werden.",
      "Your viewing history was saved by a newer version of Mr. Streamer.":
        "Dein Wiedergabeverlauf wurde von einer neueren Version von Mr. Streamer gespeichert.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "Dein Wiedergabeverlauf konnte nicht gelesen werden. Es wurde nichts geändert.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Dein Wiedergabeverlauf wurde von einer neueren Version von Mr. Streamer gespeichert. Es wurde nichts geändert.",
      "Nothing was changed. Try again.": "Es wurde nichts geändert. Versuch es erneut.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Aktualisiere Mr. Streamer, um ihn zu öffnen. Es wurde nichts geändert.",
      "It was deleted.": "Sie wurde gelöscht.",
      "Its provider no longer lists the channel.": "Sein Anbieter führt den Sender nicht mehr.",
      "{count} kept for removed providers": {
        one: "{count} für einen entfernten Anbieter behalten",
        other: "{count} für entfernte Anbieter behalten",
      },
      "{name} didn't play": "{name} wurde nicht abgespielt",
      "{list} changed meanwhile: choose it again as it shows now.":
        "{list} hat sich inzwischen geändert: Wähle ihn erneut so, wie er jetzt angezeigt wird.",
      "{name} wasn't saved": "{name} wurde nicht gespeichert",
      Remove: "Entfernen",
      Today: "Heute",
      "Next {time} · {title}": "Danach {time} · {title}",
      "Loading…": "Lädt…",
      "Back to Schedule": "Zurück zum Programm",
      "catch-up": "Replay",
      "reminder.cancel": "Löschen",
      "Play {title} from start": "{title} von Anfang an abspielen",
      "Notifications are off for Mr. Streamer, so no reminder was set.":
        "Mitteilungen sind für Mr. Streamer aus, daher wurde keine Erinnerung gesetzt.",
      "Open iOS Settings": "iOS-Einstellungen öffnen",
      "iOS holds 64 reminders. Cancel one to set another.":
        "iOS speichert höchstens 64 Erinnerungen. Lösche eine, um eine neue zu setzen.",
      "iOS won't show these until you turn them on.":
        "iOS zeigt sie erst, wenn du Mitteilungen einschaltest.",
      "No reminders yet.": "Noch keine Erinnerungen.",
      "iOS notifies you as each one starts. A reminder never records or plays.":
        "iOS benachrichtigt dich, sobald die jeweilige Sendung beginnt. Eine Erinnerung nimmt nie auf und spielt nie ab.",
      "Not scheduled by iOS · won't notify": "Nicht von iOS geplant · keine Mitteilung",
      "Starting now on {channel}": "Beginnt jetzt auf {channel}",
    },
    "es-ES": {
      "Choose a channel's Schedule": "Elige la programación de un canal",
      "Back to Guide": "Volver a la guía",
      "No live channels": "No hay canales en directo",
      "{provider} lists no live channels.": "{provider} no ofrece canales en directo.",
      "Your providers list no live channels.": "Tus proveedores no ofrecen canales en directo.",
      All: "Todos",
      "More in Schedule": "Más en la programación",
      "Schedule for {channel}": "Programación de {channel}",
      shown: "mostrada",
      now: "ahora",
      "Last watched": "Visto por última vez",
      Recent: "Recientes",
      "Play {channel}": "Reproducir {channel}",
      "Lists the countries": "Muestra los países",
      "Clear {name}": "Quitar {name}",
      Connecting: "Conectando",
      favourite: "favorito",
      "{name}, all {total}": "{name}, ver todo ({total})",
      "Channels are still loading.": "Los canales aún se están cargando.",
      "Channels from {providers} are still loading.":
        "Los canales de {providers} aún se están cargando.",
      "Enter the password for {providers} in Settings.":
        "Introduce la contraseña de {providers} en Ajustes.",
      Countries: "Países",
      "The providers that loaded list no channels.":
        "Los proveedores que se cargaron no ofrecen canales.",
      "{count} channels": { one: "{count} canal", other: "{count} canales" },
      "Saved from {provider}: {why}": "Guardados de {provider}: {why}",
      "password needed in Settings": "falta la contraseña en Ajustes",
      "Favourites changed": "Los favoritos cambiaron",
      "Nothing was moved. They changed while you arranged them: edit them as they are now.":
        "No se movió nada. Cambiaron mientras los ordenabas: edítalos como están ahora.",
      "The order wasn't saved": "El orden no se guardó",
      "Nothing was moved: the list was closed.": "No se movió nada: la lista se cerró.",
      "Couldn't save the order": "No se pudo guardar el orden",
      "Couldn't add {name}": "No se pudo añadir {name}",
      "Couldn't remove {name}": "No se pudo quitar {name}",
      "Its provider no longer lists it. Nothing was changed.":
        "Su proveedor ya no lo ofrece. No se ha cambiado nada.",
      "Its provider lists it as more than one channel now. Nothing was changed: star the one you want.":
        "Su proveedor ahora lo ofrece como más de un canal. No se ha cambiado nada: marca con una estrella el que quieras.",
      "Its provider was removed. Nothing was changed.":
        "Se quitó su proveedor. No se ha cambiado nada.",
      Edit: "Editar",
      "Couldn't read your viewing history.": "No se pudo leer tu historial de reproducción.",
      "Your viewing history was saved by a newer version of Mr. Streamer.":
        "Tu historial de reproducción lo guardó una versión más reciente de Mr. Streamer.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "No se pudo leer tu historial de reproducción. No se ha cambiado nada.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Tu historial de reproducción lo guardó una versión más reciente de Mr. Streamer. No se ha cambiado nada.",
      "Nothing was changed. Try again.": "No se ha cambiado nada. Vuelve a intentarlo.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Actualiza Mr. Streamer para abrirlo. No se ha cambiado nada.",
      "It was deleted.": "Se eliminó.",
      "Its provider no longer lists the channel.": "Su proveedor ya no ofrece el canal.",
      "{count} kept for removed providers": {
        one: "{count} guardado para un proveedor eliminado",
        other: "{count} guardados para proveedores eliminados",
      },
      "{name} didn't play": "{name} no se reprodujo",
      "{list} changed meanwhile: choose it again as it shows now.":
        "{list} cambió mientras tanto: vuelve a elegirlo tal como aparece ahora.",
      "{name} wasn't saved": "{name} no se guardó",
      Remove: "Quitar",
      Today: "Hoy",
      "Next {time} · {title}": "Después {time} · {title}",
      "Loading…": "Cargando…",
      "Back to Schedule": "Volver a la programación",
      "catch-up": "ver emitidos",
      "reminder.cancel": "Cancelar",
      "Play {title} from start": "Ver {title} desde el principio",
      "Notifications are off for Mr. Streamer, so no reminder was set.":
        "Las notificaciones de Mr. Streamer están desactivadas, así que no se puso ningún recordatorio.",
      "Open iOS Settings": "Abrir Ajustes de iOS",
      "iOS holds 64 reminders. Cancel one to set another.":
        "iOS admite 64 recordatorios. Cancela uno para poner otro.",
      "iOS won't show these until you turn them on.": "iOS no los mostrará hasta que las actives.",
      "No reminders yet.": "Aún no hay recordatorios.",
      "iOS notifies you as each one starts. A reminder never records or plays.":
        "iOS te avisa cuando empieza cada uno. Un recordatorio nunca graba ni reproduce.",
      "Not scheduled by iOS · won't notify": "iOS no lo ha programado · no avisará",
      "Starting now on {channel}": "Empieza ahora en {channel}",
    },
  },
);

const KEPT = [
  "Your viewing history couldn't be read. Nothing was changed.",
  "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.",
] as const satisfies readonly Parameters<typeof t>[0][];

/** `error` with viewing.ts's English storage failure translated into the interface language. */
export function inLanguage(error: AppError): AppError {
  if (error.kind !== "unexpected") return error;
  const kept = KEPT.find((each) => each === error.detail);

  return kept ? { ...error, detail: t(kept) } : error;
}
