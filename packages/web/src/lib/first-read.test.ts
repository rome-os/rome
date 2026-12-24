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

it("keeps waiting while a first read is retried by itself", async () => {
  const client = new QueryClient();
  let reads = 0;
  const observer = new QueryObserver(client, {
    queryKey: ["retried"],
    retry: 1,
    retryDelay: 20,
    queryFn: async () => {
      reads += 1;
      if (reads === 1) throw new Error("down");
      return "up";
    },
  });
  const waited: boolean[] = [];
  const stop = observer.subscribe((result) => {
    if (result.failureCount === 1) waited.push(awaitsFirstRead(result));
  });
  await observer.refetch({ cancelRefetch: false });
  expect(waited).toContain(true);
  expect(waited).not.toContain(false);
  expect(awaitsFirstRead(observer.getCurrentResult())).toBe(false);
  stop();
});
