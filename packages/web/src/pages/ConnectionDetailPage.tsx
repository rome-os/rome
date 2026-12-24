import { useState } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSettingsBack } from "@/hooks/use-settings-back";
import { ServicePane } from "@/components/connections/service-page";
import { resolveRoute, viewRoute } from "@/lib/connection-routes";
import { connectionsRefreshInterval, fetchConnectionsView } from "@/lib/connections-api";
import { useActiveLocale } from "@/hooks/use-active-locale";
import { Measure, Page, Section } from "@rome-os/ui/page";

/**
 * A kind's Connection detail page (`/settings/connections/:serviceId`), or one
 * account's, where its kind lists several.
 *
 * Self-loads `GET /api/connections`, and
 * resolves `:serviceId` as a kind, or an account by its id
 * (`resolveRoute`). An older route (a channel id, or GitHub's whole-account
 * way) redirects to the kind that holds it, and an unmatched one back to the
 * list. The detail is the shared `ServicePane`, as in the list.
 */

const BACK_TO_LIST = "/settings/connections";

// A store's permanent `.myshopify.com` domain, as core validates it.
const SHOPIFY_SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

const CONNECTIONS_QUERY_KEY = ["connection-detail", "connections"] as const;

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

export default function ConnectionDetailPage() {
  const { serviceId } = useParams<{ serviceId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const language = useActiveLocale();
  const connectionsQuery = useConnections(language);

  const loading = connectionsQuery.isLoading;
  const kinds = connectionsQuery.data?.kinds ?? [];
  const connections = connectionsQuery.data?.connections ?? [];
  // The guardian's own Telegram account had this route when it showed on the
  // Telegram bot's card.
  const requested = serviceId === "telegram-user" ? "telegram_user" : serviceId;
  const view = requested ? resolveRoute(kinds, connections, requested) : null;

  // An account's page steps back to its service's.
  const parent = view?.account ? view.kind : null;
  const back = () =>
    navigate(parent ? `${BACK_TO_LIST}/${encodeURIComponent(parent.kind)}` : BACK_TO_LIST);
  // Registered here as well as by the pane, which is absent while loading or
  // after a failed load, so Escape steps back in those states too.
  useSettingsBack(back, parent?.name);

  const refresh = () => {
    void connectionsQuery.refetch();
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
      <ServicePane
        key={route}
        view={view}
        connections={connections}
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
        onClose={back}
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
