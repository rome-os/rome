// What a kind of connection declares for once an account of it is connected.
// Vocabulary: docs/design/connections.md#intro.

/** Words by language code, such as `en` or `zh-CN`, English always among them. */
export type IntroWords = { en: string } & Record<string, string>;

/**
 * One sentence on what the connection is good for, with at most one thing the
 * guardian can say, which Rome can do today. It follows "Gmail is connected.",
 * so it does not name the service again.
 */
export type ConnectionIntro = IntroWords;

/** The new things of a kind's own source that Rome tells the guardian about without being asked. */
export interface AutoFollow {
  kinds: Record<string, boolean>;
  /** Said once the follow is on: what it does and how to stop it. */
  intro: ConnectionIntro;
  /**
   * Said when this attempt did not turn the follow on, and how to try again.
   * It never says the follow is off: one from an earlier connection of the
   * same account outlives a disconnect.
   */
  failed: ConnectionIntro;
}

/** Words in `language`: its own, then Simplified Chinese for Traditional, then English. */
export function wordsIn(words: IntroWords, language: string | null | undefined): string {
  return (
    (language ? words[language] : undefined) ??
    (language === "zh-TW" ? words["zh-CN"] : undefined) ??
    words.en
  );
}
