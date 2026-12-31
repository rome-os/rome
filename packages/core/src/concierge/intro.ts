// What Rome says once an account or a device's ability is connected.
// Vocabulary: docs/design/connections.md#intro.

/** Words by language code, such as `en` or `zh-CN`, English always among them. */
export type IntroWords = { en: string } & Record<string, string>;

/**
 * One sentence on what the connection is good for, with at most one thing the
 * guardian can say, which Rome can do today. It follows "Gmail is connected.",
 * so it does not name the service again.
 */
export type ConnectionIntro = IntroWords;

/** Words in `language`: its own, then Simplified Chinese for Traditional, then English. */
export function wordsIn(words: IntroWords, language: string | null | undefined): string {
  return (
    (language ? words[language] : undefined) ??
    (language === "zh-TW" ? words["zh-CN"] : undefined) ??
    words.en
  );
}
