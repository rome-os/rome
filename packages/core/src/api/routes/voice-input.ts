import { Hono } from "hono";
import { type VoiceTermsSetting, voiceTermsSettingUpdateSchema } from "@rome/api-types/voice-input";
import type { ApiDeps } from "../deps.js";
import { NO_VOICE_INPUT } from "../../voice-input/index.js";
import {
  createVoiceTermsFile,
  readVoiceTermsSend,
  saveVoiceTermsSend,
} from "../../voice-input/voice-terms.js";

export function voiceInputRoutes(
  deps: Pick<ApiDeps, "voiceInput">,
  // Tests point it at a temp file.
  termsFile?: string,
): Hono {
  const app = new Hono();
  app.get("/voice-input", async (c) => c.json(await (deps.voiceInput ?? NO_VOICE_INPUT).info()));

  // Settings' Voice terms switch: the `send` line of memory/voice-terms.md.
  app.get("/voice-input/terms", async (c) => {
    return c.json((await readVoiceTermsSend(termsFile)) satisfies VoiceTermsSetting);
  });

  app.put("/voice-input/terms", async (c) => {
    const parsed = voiceTermsSettingUpdateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send true or false, or create: true" }, 400);
    // Edit only needs a file to open: one made meanwhile keeps its setting.
    if ("create" in parsed.data) await createVoiceTermsFile(termsFile);
    else if (!(await saveVoiceTermsSend(parsed.data.send, termsFile))) {
      return c.json(
        {
          error:
            "Couldn't change voice-terms.md. It may have just changed, or its front matter needs a fix in Memory. Try again.",
        },
        409,
      );
    }
    return c.json((await readVoiceTermsSend(termsFile)) satisfies VoiceTermsSetting);
  });
  return app;
}
