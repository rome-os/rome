import { useTranslation } from "react-i18next";
import {
  Section,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle,
} from "@rome-os/ui/page";
import { DiscordServersSection } from "@/components/connections/discord-servers-section";
import { DiscordPanel, useTeamDiscord } from "@/components/team-discord";

/**
 * The connected view of Rome's Discord bot on its Connections page: the
 * servers it was added to, then the signed-in person's own Discord account,
 * the same panel and data as their line on Settings → Team.
 */
export function DiscordAppView({
  onDisconnect,
  disconnecting,
}: {
  onDisconnect: () => void;
  disconnecting: boolean;
}) {
  const { t } = useTranslation("settings");
  const { data: discord } = useTeamDiscord();
  return (
    <div className="space-y-8">
      <DiscordServersSection onDisconnect={onDisconnect} disconnecting={disconnecting} />
      {discord?.on && (
        <Section className="gap-3">
          <SectionHeader>
            <SectionHeading>
              <SectionTitle className="text-ui font-medium">
                {t("channels.discordApp.yourAccount")}
              </SectionTitle>
              {!discord.you && (
                <SectionDescription>{t("channels.discordApp.yourAccountHint")}</SectionDescription>
              )}
            </SectionHeading>
          </SectionHeader>
          <DiscordPanel discord={discord} mine alone />
        </Section>
      )}
    </div>
  );
}
