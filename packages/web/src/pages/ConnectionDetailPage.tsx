import { useState } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSettingsBack } from "@/hooks/use-settings-back";
import { ComposioDetailPane, KindDetailPane } from "@/components/connections/kind-detail";
import { resolveRoute, viewRoute } from "@/lib/connection-cards";
import {
  connectionsRefreshInterval,
  fetchComposioStatus,
  fetchConnectionsView,
} from "@/lib/connections-api";
import { useActiveLocale } from "@/hooks/use-active-locale";
import type { ComposioCliStatus } from "@/lib/provider-types";
import { Measure, Page, Section } from "@rome-os/ui/page";

/**
 * A kind's Connection detail page (`/settings/connections/:serviceId`), or one
 * account's, where its kind lists several.
 *
 * Self-loads `GET /api/connections` (plus the Composio account status), and
 * resolves `:serviceId` as a kind, or an account by its id
 * (`resolveRoute`). An older route (a channel id, or GitHub's whole-account
 * way) redirects to the kind that holds it, and an unmatched one back to the
 * list. The detail is the shared `KindDetailPane`, as in the list.
 */

const BACK_TO_LIST = "/settings/connections";

// A store's permanent `.myshopify.com` domain, as core validates it.
const SHOPIFY_SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

const CONNECTIONS_QUERY_KEY = ["connection-detail", "connections"] as const;
/** Composio's own detail, beside the kinds' routes. */
const COMPOSIO_ROUTE = "composio";
const COMPOSIO_QUERY_KEY = ["connection-detail", "composio"] as const;

// Each read names the language the dashboard shows, which core writes each
// kind's `about` in, so switching it reads them again.
function useConnections(language: string) {
  const [refreshInterval] = useState(() => connectionsRefreshInterval());
  return useQuery({
    queryKey: [...CONNECTIONS_QUERY_KEY, language],
    queryFn: () => fetchConnectionsView(language),
    placeholderData: (previous) => previous,
    refetchInterval: (query) => refreshInterval(query.state.data?.kinds),
  });
}

function useComposioStatus(language: string) {
  return useQuery<ComposioCliStatus | null>({
    queryKey: [...COMPOSIO_QUERY_KEY, language],
    queryFn: () => fetchComposioStatus(language),
    placeholderData: (previous) => previous,
  });
}

export default function ConnectionDetailPage() {
  const { serviceId } = useParams<{ serviceId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const language = useActiveLocale();
  const connectionsQuery = useConnections(language);
  const composioQuery = useComposioStatus(language);

  const loading = connectionsQuery.isLoading || composioQuery.isLoading;
  const backToList = () => navigate(BACK_TO_LIST);
  // Registered here as well as by the pane, which is absent while loading or
  // after a failed load, so Escape steps back in those states too.
  useSettingsBack(backToList);

  const refresh = () => {
    void connectionsQuery.refetch();
    void composioQuery.refetch();
  };
  const flash = (message: string) => toast(message);
  // A freshly added account has no card until the list refetches; navigating
  // first would hit the unknown-route redirect. A refetch that still lacks it
  // throws, so the add button reports the failure instead of the page
  // silently falling back to the list.
  const openAccount = async (connectionId: string) => {
    const { data } = await connectionsQuery.refetch();
    const view = data && resolveRoute(data.kinds, data.connections, connectionId);
    if (!view) throw new Error();
    const route = viewRoute(view);
    // A reconnect lands on the card already open, which needs no new entry.
    if (route !== serviceId) navigate(`${BACK_TO_LIST}/${encodeURIComponent(route)}`);
  };

  if (loading) {
    return <DetailSkeleton />;
  }

  if (connectionsQuery.isError) {
    return (
      <Page>
        <Measure>
          <Alert variant="destructive">
            <AlertTitle>Couldn&apos;t load this connection</AlertTitle>
            <AlertDescription className="space-y-3">
              <p>
                {connectionsQuery.error instanceof Error
                  ? connectionsQuery.error.message
                  : "Failed to load connections."}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void connectionsQuery.refetch()}
              >
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        </Measure>
      </Page>
    );
  }

  const composio = composioQuery.data ?? null;
  const kinds = connectionsQuery.data?.kinds ?? [];
  const connections = connectionsQuery.data?.connections ?? [];
  // The guardian's own Telegram account had this route when it showed on the
  // Telegram bot's card.
  const requested = serviceId === "telegram-user" ? "telegram_user" : serviceId;
  const view = requested ? resolveRoute(kinds, connections, requested) : null;

  if (serviceId === COMPOSIO_ROUTE) {
    return (
      <Page>
        <ComposioDetailPane
          composio={composio}
          backLabel="Connections"
          onClose={backToList}
          onRefresh={refresh}
          onFlash={flash}
        />
      </Page>
    );
  }

  // Unknown / unmatched route — back to the list.
  if (!view) {
    return <Navigate to={BACK_TO_LIST} replace />;
  }
  // An older route opens the kind that holds it at the kind's own route,
  // keeping the query (GitHub's connect returns with one).
  const route = viewRoute(view);
  if (route !== serviceId) {
    const query = searchParams.toString();
    return (
      <Navigate
        to={`${BACK_TO_LIST}/${encodeURIComponent(route)}${query ? `?${query}` : ""}`}
        replace
      />
    );
  }

  // Core sends a signed-out browser here with `?shop=` when Shopify installed
  // the app, so after sign-in the guardian connects that store without typing it.
  const installedShop = view.kind.kind === "shopify" ? searchParams.get("shop") : null;
  const shopToConnect =
    installedShop && SHOPIFY_SHOP_DOMAIN.test(installedShop) ? installedShop : null;

  return (
    <Page>
      <KindDetailPane
        key={route}
        view={view}
        connections={connections}
        composio={composio}
        backLabel="Connections"
        notice={
          shopToConnect ? (
            <Alert>
              <AlertTitle>Finish connecting {shopToConnect}</AlertTitle>
              <AlertDescription className="space-y-3">
                <p>Shopify installed Rome OS on this store. Connect it so Rome can work in it.</p>
                <Button asChild size="sm">
                  <a href={`/api/oauth/shopify/start?shop=${encodeURIComponent(shopToConnect)}`}>
                    Connect {shopToConnect}
                  </a>
                </Button>
              </AlertDescription>
            </Alert>
          ) : null
        }
        onClose={backToList}
        onOpen={(accountId) => navigate(`${BACK_TO_LIST}/${encodeURIComponent(accountId)}`)}
        onRefresh={refresh}
        onFlash={flash}
        onOpenAccount={openAccount}
      />
    </Page>
  );
}

function DetailSkeleton() {
  return (
    <Page>
      <Measure>
        <Section>
          <div className="space-y-4">
            <Skeleton className="h-5 w-28" />
            <div className="flex items-center gap-3">
              <Skeleton className="size-9 rounded-8" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-5 w-40" />
                <Skeleton className="h-4 w-24" />
              </div>
            </div>
          </div>
          <Skeleton className="h-28 w-full rounded-8" />
          <Skeleton className="h-16 w-full rounded-8" />
        </Section>
      </Measure>
    </Page>
  );
}
