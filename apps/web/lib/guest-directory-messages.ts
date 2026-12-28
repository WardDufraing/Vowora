import type { AppLocale } from "../i18n/messages";

export const directoryMessages = {
  en: {
    search: "Search guest or group names",
    all: "All",
    results: "Matching groups",
    categories: "Totals by event and dietary requirement",
    scope:
      "Totals cover the whole list, even when filtered. Event parts and dietary requirements can overlap. The overall total counts each guest once.",
    view: "View details",
    preview: "Export preview",
    description:
      "Check how many groups match across all pages. No file is created.",
    format: "File format",
    capacity: "Include event capacity summary",
    check: "Check selection",
    changed: "Access or labels changed. Review the refreshed list.",
    error: "Could not check the selection. Try again.",
  },
  nl: {
    search: "Zoeken op gast- of groepsnaam",
    all: "Alle",
    results: "Gevonden groepen",
    categories: "Totalen per onderdeel en dieetwens",
    scope:
      "De totalen gelden voor de hele lijst, ook met filters. Onderdelen en dieetwensen kunnen overlappen. Het algemene totaal telt elke gast één keer.",
    view: "Details bekijken",
    preview: "Exportvoorbeeld",
    description:
      "Controleer hoeveel groepen op alle pagina’s aan de filters voldoen. Er wordt geen bestand gemaakt.",
    format: "Bestandsindeling",
    capacity: "Capaciteitsoverzicht per onderdeel opnemen",
    check: "Selectie controleren",
    changed:
      "De toegang of labels zijn gewijzigd. Controleer de vernieuwde lijst.",
    error: "De selectie kon niet worden gecontroleerd. Probeer het opnieuw.",
  },
  fr: {
    search: "Rechercher un invité ou un groupe par nom",
    all: "Tous",
    results: "Groupes correspondants",
    categories: "Totaux par étape et par besoin alimentaire",
    scope:
      "Les totaux couvrent toute la liste, même filtrée. Les étapes et les besoins alimentaires peuvent se recouper. Le total général compte chaque invité une seule fois.",
    view: "Voir les détails",
    preview: "Aperçu de l’export",
    description:
      "Vérifiez le nombre de groupes correspondants sur toutes les pages. Aucun fichier ne sera créé.",
    format: "Format du fichier",
    capacity: "Inclure le récapitulatif des capacités par étape",
    check: "Vérifier la sélection",
    changed:
      "Les droits ou les étiquettes ont changé. Vérifiez la liste actualisée.",
    error: "Impossible de vérifier la sélection. Réessayez.",
  },
  de: {
    search: "Nach Gast- oder Gruppennamen suchen",
    all: "Alle",
    results: "Passende Gruppen",
    categories: "Summen nach Veranstaltungsteil und Ernährungsbedarf",
    scope:
      "Die Summen gelten auch bei aktiven Filtern für die gesamte Liste. Veranstaltungsteile und Ernährungsbedürfnisse können sich überschneiden. Die Gesamtsumme zählt jeden Gast einmal.",
    view: "Details ansehen",
    preview: "Exportvorschau",
    description:
      "Prüfe, wie viele Gruppen auf allen Seiten den Filtern entsprechen. Es wird keine Datei erstellt.",
    format: "Dateiformat",
    capacity: "Kapazitätsübersicht pro Veranstaltungsteil einschließen",
    check: "Auswahl prüfen",
    changed:
      "Zugriff oder Labels wurden geändert. Prüfe die aktualisierte Liste.",
    error: "Die Auswahl konnte nicht geprüft werden. Versuche es erneut.",
  },
} satisfies Record<AppLocale, Record<string, string>>;
