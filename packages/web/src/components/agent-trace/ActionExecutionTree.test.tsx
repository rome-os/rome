// @rstest-environment jsdom
import { afterEach, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import { ActionExecutionTree, type ActionNode } from "./ActionExecutionTree";

afterEach(() => cleanup());

const node = (id: string, actionName: string, service?: string): ActionNode => ({
  id,
  actionName,
  ...(service ? { service } : {}),
  status: "success",
  durationMs: 10,
  children: [],
});

it("names a service's tool with its service, and any other action by its own name", () => {
  render(
    <ActionExecutionTree
      roots={[node("a", "shopify:call", "shopify"), node("b", "system:send_message")]}
    />,
  );
  expect(screen.getByText("call shopify")).toBeTruthy();
  expect(screen.getByText("send_message")).toBeTruthy();
});
