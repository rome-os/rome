import { describe, expect, it } from "@rstest/core";
import type { TaskLinkDto } from "@rome/api-types/task-list";
import { TaskLinkReader } from "./task-link-reader";

const task = (status: TaskLinkDto["status"]): TaskLinkDto => ({
  id: "a",
  name: "First",
  status,
  endReason: null,
});

describe("TaskLinkReader", () => {
  it("reads again a first read that a reconnect overtook, once its chip is drawn again", async () => {
    const reads: Array<(tasks: TaskLinkDto[]) => void> = [];
    const reader = new TaskLinkReader(
      () => new Promise<TaskLinkDto[]>((resolve) => reads.push(resolve)),
    );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const unwatch = reader.watch("a");
    await settle();
    expect(reads).toHaveLength(1);
    // Its chip goes away, events may have been missed, then the first read answers.
    unwatch();
    reader.reconnected();
    reads[0]!([task("active")]);
    await settle();
    // Fails when the reconnect skips ids on their first read: no read follows.
    reader.watch("a");
    await settle();
    expect(reads).toHaveLength(2);
    reads[1]!([task("needs_you")]);
    await settle();
    expect(reader.state("a")).toEqual({ state: "found", task: task("needs_you") });
  });
});
