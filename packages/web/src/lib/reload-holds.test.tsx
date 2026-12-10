// @rstest-environment jsdom
import { afterEach, describe, expect, it } from "@rstest/core";
import { cleanup, render } from "@testing-library/react";
import { holdReload, isReloadHeld, useHoldReload } from "./reload-holds";

function Holder({ active }: { active: boolean }) {
  useHoldReload(active);
  return null;
}

afterEach(cleanup);

describe("reload holds", () => {
  it("holds while any part of the page holds", () => {
    expect(isReloadHeld()).toBe(false);
    const first = render(<Holder active />);
    const release = holdReload();
    expect(isReloadHeld()).toBe(true);

    first.rerender(<Holder active={false} />);
    expect(isReloadHeld()).toBe(true);
    release();
    expect(isReloadHeld()).toBe(false);
  });

  it("lets go when the holding part goes away", () => {
    const holder = render(<Holder active />);
    holder.unmount();
    expect(isReloadHeld()).toBe(false);
  });
});
