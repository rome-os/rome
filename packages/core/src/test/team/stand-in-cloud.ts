// A stand-in for the Rome Cloud sign-in a browser makes, on a loopback port.
// `/oauth2/authorize` plays the browser already signed in to Rome Cloud as
// `account`: it issues a code bound to the PKCE challenge and redirects back.
// `/oauth2/token` redeems the code for that account's id_token only when the
// verifier matches the challenge, and `/oauth2/jwks` serves the key that
// signed it. Every other path answers 503.

import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import jwt from "jsonwebtoken";
import { allowVerifierServer } from "./network.js";

export interface CloudAccount {
  accountId: string;
  email: string;
}

export interface StandInCloud {
  origin: string;
  /** The account the next authorize signs in as. */
  signInAs(account: CloudAccount): void;
  close(): Promise<void>;
}

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

const KEY_ID = "stand-in";

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export async function startStandInCloud(): Promise<StandInCloud> {
  let account: CloudAccount | null = null;
  let origin = "";
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: KEY_ID, use: "sig", alg: "ES256" };
  const codes = new Map<
    string,
    { challenge: string; nonce: string | null; account: CloudAccount }
  >();
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (req.method === "GET" && url.pathname === "/oauth2/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      const challenge = url.searchParams.get("code_challenge");
      if (!account || !redirectUri || !state || !challenge) {
        res.writeHead(400).end();
        return;
      }
      const code = randomBytes(16).toString("base64url");
      codes.set(code, { challenge, nonce: url.searchParams.get("nonce"), account });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", state);
      back.searchParams.set("iss", origin);
      res.writeHead(302, { location: back.toString() }).end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/oauth2/jwks") {
      json(res, 200, { keys: [jwk] });
      return;
    }
    if (req.method === "POST" && url.pathname === "/oauth2/token") {
      const form = await readForm(req);
      const code = form.get("code") ?? "";
      const grant = codes.get(code);
      codes.delete(code);
      if (!grant || challengeOf(form.get("code_verifier") ?? "") !== grant.challenge) {
        json(res, 400, { error: "invalid_grant" });
        return;
      }
      json(res, 200, {
        id_token: jwt.sign({ nonce: grant.nonce, email: grant.account.email }, privateKey, {
          algorithm: "ES256",
          keyid: KEY_ID,
          subject: grant.account.accountId,
          audience: form.get("client_id") ?? "",
          issuer: origin,
          expiresIn: 300,
        }),
        token_type: "Bearer",
        favor_viewer_token: `favor-${grant.account.accountId}`,
      });
      return;
    }
    res.writeHead(503).end();
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => res.writeHead(500).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stand-in cloud has no port");
  const disallow = allowVerifierServer(address.port);
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    signInAs(next) {
      account = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        disallow();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
