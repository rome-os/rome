import { it } from "@rstest/core";
import { expectFreshWorkerState } from "./module-state.js";

it("starts with a fresh module and environment", expectFreshWorkerState);
