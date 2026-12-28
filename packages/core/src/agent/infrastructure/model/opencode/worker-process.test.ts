import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { runOpenCodeProcess } from "./worker-process.js";

let root: string;
let entry: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rome-oc-process-"));
  entry = join(root, "test.mjs");
  await writeFile(
    entry,
    `
    import {writeFileSync} from 'node:fs';
    process.on("message",m=>{
      if(m.type==="open"){
        writeFileSync("session.sqlite","fixture");
        process.send({type:"ready",sessionID:m.sessionID});
        process.send({type:"opened",resume:m.resume,home:process.env.HOME===process.cwd(),args:process.execArgv});
      }else if(m.type==="crash")process.exit(0);
      else if(m.type==="disconnect"){ setInterval(()=>{},1000); process.disconnect(); }
      else if(m.type==="close"){
        process.send({type:"closed"});
        process.disconnect();
      }
    });
  `,
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const request = () => ({
  root,
  entry,
  workingDir: root,
  model: "test/model",
  system: "test",
  billingScope: "local",
  signal: new AbortController().signal,
});

it("needs a shutdown acknowledgement as well as a clean exit", async () => {
  let resume = "";
  await runOpenCodeProcess(request(), async (worker) => {
    resume = worker.sessionID;
    expect(await worker.next()).toEqual({ type: "opened", resume: false, home: true, args: [] });
    return "settled";
  });
  const again = { ...request(), resume };
  await expect(
    runOpenCodeProcess(again, async (worker) => {
      expect(await worker.next()).toMatchObject({ resume: true });
      await worker.send({ type: "crash" });
      await worker.next();
      return "settled";
    }),
  ).rejects.toThrow("stopped");
  const run = rs.fn(async () => "settled" as const);
  await expect(runOpenCodeProcess(again, run)).rejects.toThrow("cleanly");
  expect(run).not.toHaveBeenCalled();
});

it("stops a disconnected worker even if it remains alive", async () => {
  await expect(
    runOpenCodeProcess(request(), async (worker) => {
      await worker.next();
      await worker.send({ type: "disconnect" });
      await worker.next();
      return "settled";
    }),
  ).rejects.toThrow("stopped");
});

it("aborting the owner stops the process and rejects a pending read", async () => {
  const owner = new AbortController();
  await expect(
    runOpenCodeProcess({ ...request(), signal: owner.signal }, async (worker) => {
      await worker.next();
      owner.abort();
      expect(worker.signal.aborted).toBe(true);
      await worker.next();
      return "settled";
    }),
  ).rejects.toThrow();
});
