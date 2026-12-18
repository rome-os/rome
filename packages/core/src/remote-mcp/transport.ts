import { lookup } from "node:dns";
import { isIP } from "node:net";
import { Agent } from "undici";
import ipaddr from "ipaddr.js";

export function publicEndpoint(url: URL) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
    url.hostname !== "localhost"
  );
}

// Check the address at socket creation so a second DNS answer cannot change the destination.
const dispatcher = new Agent({
  autoSelectFamily: false,
  connect: {
    lookup(host, _options, done) {
      lookup(host, { family: 4 }, (error, address, family) => {
        if (error) return done(error, address, family);
        if (ipaddr.parse(address).range() !== "unicast") {
          return done(new Error("Private destination"), "", 4);
        }
        done(null, address, family);
      });
    },
  },
});

export async function remoteFetch(input: string | URL, init?: RequestInit) {
  if (!publicEndpoint(new URL(input))) throw new Error("Expected a public HTTPS endpoint");
  const timeout = AbortSignal.timeout(30000);
  const options = {
    ...init,
    dispatcher,
    redirect: "error" as const,
    signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
  };
  return fetch(input, options);
}
