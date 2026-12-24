import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Bot } from "lucide-react";
import { agentLabel } from "@rome/api-types/account-agents";
import type { ChatLink } from "@rome/api-types/connection-kinds";
import type { ListedSpace } from "@rome/api-types/spaces";
import { DefaultRules } from "@/components/connections/chat-rules-section";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { SettingText, wordedSetting } from "@/components/connections/setting-text";
import { OpeningRow, SpaceBlock } from "@/components/connections/spaces";
import { TileConnect } from "@/components/connections/tile-connect";
import { useTeamSlack } from "@/components/team-slack";
import { Button } from "@/components/ui/button";
import {
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
import { accountParts, type AccountParts, type Reach } from "@/lib/account-parts";
import {
  type Account,
  type ApiConnection,
  type Kind,
  runningSetup,
  type Setting,
} from "@/lib/connections-api";

/**
 * What stands inside one account, as rows of its card. Every service has the
 * same blocks in the same order, each shown only where the account has it: the
 * step still to do, what Rome reaches, where it chats and by which rules, and what
 * to check at the service. Which blocks an account has: `accountParts`.
 */
export function AccountBlocks({
  kind,
  account,
  connection,
  connections,
  onOpenSpace,
  onOpenChatRules,
  query,
  onQuery,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  account: Account;
  connection: ApiConnection | undefined;
  /** Those of the kind. */
  connections: readonly ApiConnection[];
  onOpenSpace: (space: ListedSpace) => void;
  onOpenChatRules: () => void;
  query: string;
  onQuery: (query: string) => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const parts = accountParts(kind, account, connection);
  return (
    <>
      {parts.toDo.map((setting) => (
        <ToDoRow key={setting.id + setting.url} setting={setting} service={kind.name} />
      ))}
      {parts.reach && (
        <ReachRow
          kind={kind}
          reach={parts.reach}
          resume={runningSetup([connection])}
          onRefresh={onRefresh}
          onFlash={onFlash}
        />
      )}
      {parts.chats && connection && (
        <SpaceBlock
          service={kind.name}
          connection={connection}
          connections={connections}
          onOpen={onOpenSpace}
          query={query}
          onQuery={onQuery}
        />
      )}
      {parts.workspace && <WorkspaceRow accountId={connection?.account?.id ?? null} />}
      {parts.agent && <AgentRow agent={parts.agent} />}
      {parts.chatRules && <ChatRulesRow connection={connection} onOpen={onOpenChatRules} />}
      {parts.toCheck.length > 0 && <ToCheckRow settings={parts.toCheck} service={kind.name} />}
      {parts.chatLink && <ChatLinkRow link={parts.chatLink} />}
    </>
  );
}

function ToDoRow({ setting, service }: { setting: Setting; service: string }) {
  const { t } = useTranslation("settings");
  const { text, url } = wordedSetting(setting, t);
  const open = t("connections.accounts.open", { name: service });
  return (
    <ListRow className="flex-wrap">
      <ListRowContent className="min-w-48">
        <ListRowTitle className="wrap-anywhere">{text}</ListRowTitle>
        <ListRowDescription>{t("connections.accountGuide.rechecking")}</ListRowDescription>
      </ListRowContent>
      {url && (
        <Button asChild size="sm">
          <a href={url} target="_blank" rel="noreferrer" aria-label={`${open}: ${text}`}>
            {open}
          </a>
        </Button>
      )}
    </ListRow>
  );
}

function ReachRow({
  kind,
  reach,
  resume,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  reach: Reach;
  /** A sign-in still under way, such as from before a reload. */
  resume?: string;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const change = t(`connections.reach.${reach.of}.change`);
  return (
    <ListRow className="flex-wrap">
      <ListRowContent className="min-w-48">
        <ListRowTitle>{t(`connections.reach.${reach.of}.title`)}</ListRowTitle>
        {reach.parts.map(({ owner, chosen }) => (
          <ListRowDescription key={owner ?? ""} className="wrap-anywhere">
            {owner ? `${owner}: ` : null}
            {chosenLine(reach.of, chosen, t)}
          </ListRowDescription>
        ))}
      </ListRowContent>
      {reach.change && "url" in reach.change ? (
        <Button asChild size="sm" variant="outline">
          <a href={reach.change.url} target="_blank" rel="noreferrer">
            {change}
          </a>
        </Button>
      ) : reach.change ? (
        <TileConnect
          service={kind.kind}
          name={kind.name}
          start={reach.change.start}
          again
          label={change}
          resume={resume}
          onRefresh={onRefresh}
          onFlash={onFlash}
        />
      ) : null}
    </ListRow>
  );
}

function chosenLine(
  of: Reach["of"],
  chosen: Reach["parts"][number]["chosen"],
  t: TFunction<"settings">,
): string {
  if (chosen === "all") return t("connections.reach.repositories.all");
  if (!chosen.names) return t(`connections.reach.${of}.unlisted`);
  if (chosen.names.length === 0) return t("connections.reach.pages.none");
  const names = chosen.names
    .map((name) => name || t("connections.reach.untitled"))
    .join(t("connections.reach.separator"));
  if (chosen.more === null) return t("connections.reach.moreUncounted", { names });
  return chosen.more > 0 ? t("connections.reach.more", { names, more: chosen.more }) : names;
}

/** Whether everyone in the Slack workspace can use Rome, once Rome Cloud names
 *  the workspace's installation. */
function WorkspaceRow({ accountId }: { accountId: string | null }) {
  const { data, dataUpdatedAt, refetch } = useTeamSlack();
  const workspace = data?.workspaces.find((each) => accountId && each.accountId === accountId);
  if (!workspace?.installationId) return null;
  return (
    <ListRow>
      <ListRowContent>
        <CommunityTrustSwitch
          community="workspace"
          installationId={workspace.installationId}
          trusted={workspace.trusted}
          readAt={dataUpdatedAt}
          onChanged={refetch}
        />
      </ListRowContent>
    </ListRow>
  );
}

/** The agent that answers in the account, read-only. */
function AgentRow({ agent }: { agent: NonNullable<AccountParts["agent"]> }) {
  const { t } = useTranslation("settings");
  return (
    <ListRow>
      <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <ListRowContent>
        <ListRowTitle className="truncate">
          {agent.id ? (
            <span className="font-mono">{agentLabel(agent.id)}</span>
          ) : (
            t("connections.accounts.noAgentTitle")
          )}
        </ListRowTitle>
        <ListRowDescription>
          {agent.id
            ? t(
                agent.link === "delegate"
                  ? "connections.accounts.agentAnswersForYou"
                  : "connections.accounts.agentSpeaksAs",
              )
            : t("connections.accounts.agentNone")}
        </ListRowDescription>
      </ListRowContent>
    </ListRow>
  );
}

function ToCheckRow({ settings, service }: { settings: Setting[]; service: string }) {
  const { t } = useTranslation("settings");
  return (
    <ListRow>
      <ListRowContent>
        <ListRowTitle>
          {t("connections.accountGuide.settingsTitle", { kind: service })}
        </ListRowTitle>
        <ul className="mt-1 list-disc space-y-1 pl-4 text-aux text-muted-foreground">
          {settings.map((setting) => (
            <li key={setting.id} className="wrap-anywhere">
              <SettingText setting={setting} />
            </li>
          ))}
        </ul>
      </ListRowContent>
    </ListRow>
  );
}

function ChatLinkRow({ link }: { link: ChatLink }) {
  const { t } = useTranslation("settings");
  const open = t("connections.accountGuide.chatLinkOpen");
  if (!link.qr) {
    return (
      <ListRow>
        <a
          href={link.url}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2"
        >
          {open}
        </a>
      </ListRow>
    );
  }
  return (
    <ListRow>
      {/* The code is also the link, for a guardian on the phone that has the
          app, who cannot scan their own screen. */}
      <a href={link.url} target="_blank" rel="noreferrer" className="shrink-0">
        <img src={link.qr} alt={open} className="size-24 rounded-4" />
      </a>
      <ListRowContent>{t("connections.accountGuide.chatLinkScan")}</ListRowContent>
    </ListRow>
  );
}

/** Opens the account's chat rules, and says what its chats run on while Rome
 *  listens to the account. */
function ChatRulesRow({
  connection,
  onOpen,
}: {
  connection: ApiConnection | undefined;
  onOpen: () => void;
}) {
  const { t } = useTranslation("settings");
  const listens = !(connection?.link && connection.agent === null);
  return (
    <OpeningRow onOpen={onOpen}>
      <span className="block">{t("channels.conversationSettings.chatRules.title")}</span>
      {listens && (
        <span className="block text-aux text-muted-foreground wrap-anywhere">
          <DefaultRules connection={connection} />
        </span>
      )}
    </OpeningRow>
  );
}
