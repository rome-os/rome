import type { Access } from "./service.js";

/** Notion knows an account from before by its older id or its name, and gives that id again. */
export const notionId = (held: readonly Access[], now: { lasting: string; botId: string; name: string }): string =>
  held.find(({ credential: { material }, account }) => material.lasting ? material.lasting === now.lasting : account.id === now.botId || account.name === now.name)?.account.id ?? now.lasting;
