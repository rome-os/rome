// Invite links: how a person joins the team. Each link works once and expires
// after a week. Whoever signs in through it becomes a member with the email
// they signed in with. Contract: docs/design/access.md.

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { TeamInvite, TeamInviteEmailOutcome } from "@rome/api-types/dashboard-access";
import type { DashboardAccessState } from "./dashboard-access-state.js";
import type { DashboardAccessStore, VisitorAllowList } from "./dashboard-access-store.js";
import type { TeamActor } from "./team.js";
import { normalizeVisitorEmail } from "./visitor-email.js";
import { getConfiguredInstanceOrigin } from "../instance/rome-cloud-origin.js";
import { isLoopbackHostname } from "@rome-os/libs/net";
import { createLogger } from "../logger.js";

const log = createLogger("team-invites");

/** How long an invite link works after it is made. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60_000;
/** How many links may wait to be used at once. */
export const MAX_PENDING_INVITES = 20;
/** How soon the email of one link may be sent again. */
export const RESEND_COOLDOWN_MS = 60_000;

/** One invite link as the settings record keeps it. */
export interface StoredInvite {
  id: string;
  readonly email: string | null;
  /** The secret in the link. Only the team reads it back, to copy the link again. */
  token: string;
  /** Who made the link, as the email names them. Null when Rome knew no name. */
  inviter: string | null;
  createdAt: number;
  expiresAt: number;
  /** The address the link was last emailed to. Null until a send succeeds. */
  sentTo: string | null;
  sentAt: number | null;
  /** The address the last email did not reach, so the team can retry it. Null once one gets through. */
  failedTo: string | null;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A new link's secret: 32 random bytes, base64url. */
export function newInviteToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Whether `raw` has the shape of a link's secret. */
export function isInviteToken(raw: unknown): raw is string {
  return typeof raw === "string" && TOKEN_RE.test(raw);
}

/**
 * How the person who makes a link is named in its email: the guardian by the
 * name of their person, a member by their email. Null when Rome knows neither.
 */
export async function inviterName(
  actor: TeamActor,
  guardianPerson: () => Promise<{ name: string | null } | null>,
): Promise<string | null> {
  if (actor.kind === "visitor") return actor.email;
  const guardian = await guardianPerson().catch(() => null);
  return guardian?.name?.trim() || actor.email || null;
}

/** The link's path on this Rome. */
export function invitePath(token: string): string {
  return `/join/${token}`;
}

/** A new link made at `now` by `inviter`. */
export function newInvite(inviter: string | null, now: number): StoredInvite {
  return {
    id: randomUUID(),
    email: null,
    token: newInviteToken(),
    inviter,
    createdAt: now,
    expiresAt: now + INVITE_TTL_MS,
    sentTo: null,
    sentAt: null,
    failedTo: null,
  };
}

/** The public address of this Rome, or null when it has none that another person can open. */
function publicOrigin(): string | null {
  const origin = getConfiguredInstanceOrigin();
  if (!origin) return null;
  try {
    return isLoopbackHostname(new URL(origin).hostname) ? null : origin;
  } catch {
    return null;
  }
}

/** The link's full address, or null when this Rome has no public one. */
export function inviteUrl(invite: StoredInvite): string | null {
  const origin = publicOrigin();
  return origin ? new URL(invitePath(invite.token), origin).toString() : null;
}

/** An invite link as the team sees it. */
export function inviteView(invite: StoredInvite): TeamInvite {
  return {
    id: invite.id,
    invitedEmail: invite.email,
    path: invitePath(invite.token),
    url: inviteUrl(invite),
    expiresAt: new Date(invite.expiresAt).toISOString(),
    sentTo: invite.sentTo,
    undeliveredTo: invite.failedTo,
  };
}

/** Whether `token` is this link's secret, compared in constant time. */
export function tokenMatches(invite: StoredInvite, token: string): boolean {
  const a = Buffer.from(invite.token);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The links in a settings record that still work at `now`. A malformed entry is dropped. */
export function readInvites(stored: unknown, now: number): StoredInvite[] {
  const raw = (stored as { invites?: unknown } | null)?.invites;
  if (!Array.isArray(raw)) return [];
  const invites: StoredInvite[] = [];
  for (const entry of raw) {
    const invite = parseInvite(entry);
    if (invite && invite.expiresAt > now) invites.push(invite);
  }
  return invites;
}

function parseInvite(raw: unknown): StoredInvite | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !isInviteToken(r.token)) return null;
  if (typeof r.createdAt !== "number" || typeof r.expiresAt !== "number") return null;
  return {
    id: r.id,
    // Older records kept the recipient only in the delivery fields.
    email: normalizeVisitorEmail(r.email === undefined ? (r.failedTo ?? r.sentTo) : r.email),
    token: r.token,
    inviter: typeof r.inviter === "string" && r.inviter ? r.inviter : null,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    sentTo: typeof r.sentTo === "string" ? normalizeVisitorEmail(r.sentTo) : null,
    sentAt: typeof r.sentAt === "number" ? r.sentAt : null,
    failedTo: typeof r.failedTo === "string" ? normalizeVisitorEmail(r.failedTo) : null,
  };
}

/** The invite email, in English. `url` is the link, `expiresAt` when it stops working. */
export function inviteEmail(input: { inviter: string | null; url: string; expiresAt: number }): {
  subject: string;
  text: string;
  html: string;
} {
  const who = input.inviter ?? "Someone";
  const expires = new Date(input.expiresAt).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const subject = `${who} invited you to their Rome`;
  const lines = [
    `${who} invited you to use their Rome, a personal AI agent.`,
    `Accept the invitation: ${input.url}`,
    `The link works once and expires on ${expires}. Sign in with Rome Cloud using any account. If you don't have one, you can create it there.`,
    "If you weren't expecting this, you can ignore this email.",
  ];
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const html = [
    `<p>${esc(`${who} invited you to use their Rome, a personal AI agent.`)}</p>`,
    `<p><a href="${esc(input.url)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#111;color:#fff;text-decoration:none">Accept invitation</a></p>`,
    `<p>${esc(lines[2])}</p>`,
    `<p style="color:#666">${esc(lines[3])}</p>`,
  ].join("\n");
  return { subject, text: lines.join("\n\n"), html };
}

/** What became of the email of an invite. */
export type InviteMailOutcome = TeamInviteEmailOutcome;

/** How invites leave this Rome and how the guardian hears that someone joined. */
export interface TeamInviteDelivery {
  /** Sends one invite email from this Rome's own mailbox. */
  email(mail: {
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<InviteMailOutcome>;
  /** Tells the guardian that `email` joined through an invite. */
  joined(email: string): Promise<void>;
}

/** The mailbox and push calls a {@link TeamInviteDelivery} is made of. Each throws on failure. */
export interface TeamInviteDeliveryPorts {
  /** Sends from this Rome's own Rome Mail address. A failure carries a `code`. */
  send(mail: { to: string[]; subject: string; text: string; html: string }): Promise<unknown>;
  /** Makes sure the mailbox exists. */
  provision(): Promise<unknown>;
  /** Pushes `body` to the guardian. */
  notify(body: string): Promise<unknown>;
}

// Rome is not linked to Rome Cloud, so it has no mailbox to send from.
const UNLINKED_CODES = new Set(["no_token", "unconfigured"]);

function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Invites sent from this Rome's own mailbox, and join notices pushed to the guardian. */
export function teamInviteDelivery(ports: TeamInviteDeliveryPorts): TeamInviteDelivery {
  return {
    async email(mail) {
      const message = { ...mail, to: [mail.to] };
      try {
        try {
          await ports.send(message);
        } catch (err) {
          // A Rome linked before its mailbox was made gets one now.
          if (codeOf(err) !== "inbox_not_provisioned") throw err;
          await ports.provision();
          await ports.send(message);
        }
        return "sent";
      } catch (err) {
        const code = codeOf(err);
        if (code && UNLINKED_CODES.has(code)) return "unavailable";
        log.warn("invite email not sent", {
          code: code ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
        return "failed";
      }
    },
    async joined(email) {
      await ports.notify(`${email} joined your Rome.`);
    },
  };
}

/** The sign-in page can offer member sign-in before the first member joins. */
export async function hasPendingEmailInvite(
  store: Pick<DashboardAccessStore, "invites">,
  email?: string,
): Promise<boolean> {
  const normalized = normalizeVisitorEmail(email);
  return (await store.invites(Date.now())).some(
    (invite) => invite.email !== null && (email === undefined || invite.email === normalized),
  );
}

export type InviteClaim = string | { by: "email" };

export interface RedeemDeps {
  dashboardAccessStore: Pick<DashboardAccessStore, "redeemInvite">;
  dashboardAccessState: Pick<DashboardAccessState, "load">;
  visitorAllowListSync: { push(list: VisitorAllowList): void };
  teamInviteDelivery?: Pick<TeamInviteDelivery, "joined">;
  db: Parameters<DashboardAccessState["load"]>[0];
}

/** The caller verifies the email and checks that the person is new to the team. */
export async function redeemInvite(
  deps: RedeemDeps,
  claim: InviteClaim,
  email: string,
): Promise<boolean> {
  const saved = await deps.dashboardAccessStore.redeemInvite(claim, email, Date.now());
  if (!saved) return false;
  await deps.dashboardAccessState.load(deps.db);
  deps.visitorAllowListSync.push(saved);
  log.info("member joined through an invite", { revision: saved.revision });
  // The sign-in goes on without waiting: a slow push must not hold the new
  // member at the callback. A failed push is only logged.
  void Promise.resolve()
    .then(() => deps.teamInviteDelivery?.joined(email))
    .catch((err: unknown) => {
      log.warn("join notice not sent", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return true;
}
