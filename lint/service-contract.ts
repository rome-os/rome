// Checks what the connection layer asks of a service: the members of the types in CONTRACT,
// which every service fills in. A member that is not listed there is refused, and so is a
// listed one that is gone. The contract is being cut down to what means something for any
// service (rome-os/rome#4387), so the lists only get shorter.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

type Contract = Readonly<Record<string, { file: string; members: readonly string[] }>>;

/** Each type of the contract, by the file under connections/ that declares it. `added.host` is
 *  the member `host` of the object that `added` holds. A new member, or a new type, needs a
 *  change to rome-os/rome#4387 first. */
export const CONTRACT: Contract = {
  ConnectionDescriptor: {
    file: "types.ts",
    members: [
      "connectionKind",
      "label",
      "agentSummary",
      "grant",
      "reviveProfile",
      "settingsToCheck",
      "chatLinkOf",
      "mentionedBy",
      "custody",
      "onDisconnect",
      "deprecated",
      "added",
      "added.host",
      "added.lets",
      "added.open",
      "unlisted",
      "finishesOn",
      "needsRomeCloud",
      "romesOwnAccount",
      "accountIdOf",
      "knowsAgain",
      "link",
      "startsWithConcierge",
      "chatRules",
      "autoFollow",
      "oldCalls",
      "accountText",
      "intro",
      "capabilities",
      "capabilities.messaging",
      "capabilities.actor",
      "capabilities.actor.build",
      "adapter",
      "serviceId",
      "address",
      "auth",
    ],
  },
  AuthScheme: {
    file: "types.ts",
    members: ["setup", "renew"],
  },
  ServiceAdapter: {
    file: "service-adapter.ts",
    members: [
      "requestAccess",
      "renewAccess",
      "revokeAccess",
      "tools",
      "pulls",
      "pulls.granted",
      "events",
      "isOf",
      "createClient",
      "followWhileBroken",
    ],
  },
  ServiceClient: {
    file: "service-adapter.ts",
    members: ["callTool", "pull", "listTools", "followEvents", "close"],
  },
  SetupGrant: {
    file: "setup/types.ts",
    members: [
      "credential",
      "profile",
      "connectedBy",
      "added",
      "added.address",
      "added.name",
      "added.tools",
      "summary",
    ],
  },
};

/** Each difference between `contract` and the types under `connectionsDir`. */
export function checkServiceContract(
  connectionsDir: string,
  contract: Contract = CONTRACT,
): string[] {
  return Object.entries(contract).flatMap(([type, { file, members }]) => {
    const declared = membersOf(readFileSync(join(connectionsDir, file), "utf8"), type);
    if (declared === null)
      return [
        `connections/${file} declares no ${type}. Remove it from CONTRACT in lint/service-contract.ts.`,
      ];
    return [
      ...declared
        .filter((member) => !members.includes(member))
        .map(
          (member) =>
            `connections/${file}: ${type} has a new member, ${member}. A member belongs there only when it means something for any service. What is true of a few is a contract that its reader declares, or a table where Rome decides it (rome-os/rome#4387).`,
        ),
      ...members
        .filter((member) => !declared.includes(member))
        .map(
          (member) =>
            `connections/${file}: ${type} has no ${member} any more. Remove it from CONTRACT in lint/service-contract.ts.`,
        ),
    ];
  });
}

/** The members of `type` in `text`, or null when it declares no such type. A type it is made of
 *  counts with its members when `text` declares it, and else as `...Name`. */
function membersOf(text: string, type: string): string[] | null {
  const source = ts.createSourceFile("contract.ts", text, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();

  const declarations = (name: string) =>
    source.statements.filter(
      (node): node is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
        (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
        node.name.text === name,
    );
  /** The object types that `node` holds, such as inside `Partial<…>` or an array. */
  const literalsIn = (node: ts.Node): ts.TypeLiteralNode[] => {
    if (ts.isTypeLiteralNode(node)) return [node];
    if (ts.isFunctionTypeNode(node)) return [];
    const inside: ts.TypeLiteralNode[] = [];
    ts.forEachChild(node, (child) => {
      inside.push(...literalsIn(child));
    });
    return inside;
  };
  const addMembers = (members: ts.NodeArray<ts.TypeElement>, prefix: string) => {
    for (const member of members) {
      const name = prefix + (member.name ?? member).getText(source);
      found.add(name);
      if (ts.isPropertySignature(member) && member.type)
        for (const literal of literalsIn(member.type)) addMembers(literal.members, `${name}.`);
    }
  };
  const addDeclared = (name: string, seen: readonly string[]): boolean => {
    const nodes = declarations(name);
    for (const node of nodes) {
      if (ts.isTypeAliasDeclaration(node)) addType(node.type, [...seen, name]);
      else {
        addMembers(node.members, "");
        for (const clause of node.heritageClauses ?? [])
          for (const base of clause.types) addNamed(base, base.expression, [...seen, name]);
      }
    }
    return nodes.length > 0;
  };
  const addNamed = (node: ts.TypeNode, name: ts.Node, seen: readonly string[]) => {
    const text = name.getText(source);
    if (seen.includes(text) || addDeclared(text, seen)) return;
    found.add(`...${node.getText(source).replace(/\s+/g, " ")}`);
  };
  const addType = (node: ts.TypeNode, seen: readonly string[]): void => {
    if (ts.isTypeLiteralNode(node)) addMembers(node.members, "");
    else if (ts.isParenthesizedTypeNode(node)) addType(node.type, seen);
    else if (ts.isIntersectionTypeNode(node) || ts.isUnionTypeNode(node))
      for (const part of node.types) addType(part, seen);
    else if (ts.isTypeReferenceNode(node)) addNamed(node, node.typeName, seen);
    else found.add(`...${node.getText(source).replace(/\s+/g, " ")}`);
  };

  return addDeclared(type, []) ? [...found] : null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkServiceContract(join(root, "packages", "core", "src", "connections"));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("service-contract: a service is asked for the listed members and no other");
}
