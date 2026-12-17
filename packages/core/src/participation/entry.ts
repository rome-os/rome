// The check what someone says or presses on a connection passes before anything
// runs for it. Vocabulary: docs/domains/participation.md#entry.

/** Who said or pressed it, as their connection names them. */
export interface EntryAccount {
  platform: string;
  id: string;
  /** The installation the platform says they belong to, as
   *  `MessageSender.installation` reports it. Absent for none. */
  installation?: string;
}

export type Entry<Person = unknown> =
  /** Let in as a person with a role, or as a community account of a trusted
   *  installation. */
  | { kind: "entered"; person: Person }
  /** Nobody holds the account, and it reported no trusted installation. */
  | { kind: "unknown" }
  /** The account's person has no role or is a member whose sign-in cannot be
   *  found, its connection could not verify it, or no answer could be had. */
  | { kind: "refused" };

/** Access's answer, asked once for each message, command and press. */
export interface EntryPort<Person = unknown> {
  /** Never rejects. */
  enter(account: EntryAccount): Promise<Entry<Person>>;
}
