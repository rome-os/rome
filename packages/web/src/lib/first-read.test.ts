import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it } from "@rstest/core";
import { awaitsFirstRead } from "./first-read";

it("waits for the first read only, not for a refetch after it failed", async () => {
  const client = new QueryClient();
  const observer = new QueryObserver(client, {
    queryKey: ["read"],
    retry: false,
    queryFn: () => Promise.reject(new Error("down")),
  });
  const stop = observer.subscribe(() => {});
  expect(awaitsFirstRead(observer.getCurrentResult())).toBe(true);
  await observer.refetch({ cancelRefetch: false });
  expect(awaitsFirstRead(observer.getCurrentResult())).toBe(false);

  const again = observer.refetch();
  // The query calls itself pending again, with no failure counted yet.
  expect(observer.getCurrentResult()).toMatchObject({ isPending: true, failureCount: 0 });
  expect(awaitsFirstRead(observer.getCurrentResult())).toBe(false);
  await again;
  stop();
});
