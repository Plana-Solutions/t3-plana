import { describe, expect, it } from "vite-plus/test";

import en from "./translations/en.json";
import de from "./translations/de.json";
import es from "./translations/es.json";
import fr from "./translations/fr.json";
import ja from "./translations/ja.json";
import ko from "./translations/ko.json";
import pl from "./translations/pl.json";
import ptBR from "./translations/pt-BR.json";
import ru from "./translations/ru.json";
import sv from "./translations/sv.json";
import zh from "./translations/zh.json";

type Catalog = Record<string, unknown>;

const english: Catalog = en;

const locales: ReadonlyArray<readonly [string, Catalog]> = Object.entries({
  de,
  es,
  fr,
  ja,
  ko,
  pl,
  "pt-BR": ptBR,
  ru,
  sv,
  zh,
});

// The copy of the workspace that is created on sign-in, and of the settings page it can hide.
const COPY = [
  "Relay workspace preparation timed out.",
  "Could not prepare your workspace.",
  "Could not prepare your workspace:",
  "Sign in to T3 Connect before preparing your workspace.",
  "Your workspace is being prepared",
  "Approve it to finish. The page shows the code",
  "Approve workspace",
  "Your organization has not made any settings pages available here.",
];

function keyOf(sentence: string) {
  const entry = Object.entries(english).find(
    ([, message]) => message === sentence || (Array.isArray(message) && message[0] === sentence),
  );
  if (entry === undefined) throw new Error(`No message starts with "${sentence}"`);
  return entry[0];
}

describe("workspace setup copy", () => {
  it.each(locales)("is translated in %s", (_locale, catalog) => {
    const stillEnglish = COPY.filter((sentence) => {
      const key = keyOf(sentence);
      return JSON.stringify(catalog[key]) === JSON.stringify(english[key]);
    });
    expect(stillEnglish).toEqual([]);
  });
});
