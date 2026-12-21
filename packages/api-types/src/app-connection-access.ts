export interface AppAccessProviderGuidance {
  consoleUrl: string;
  scopesUrl?: string;
  docsUrl?: string;
  scopeCheckOperation?: string;
}

const calendarRead = [
  ["calendar:calendar.event:read", "calendar:calendar:readonly", "calendar:calendar"],
];
const sheetsRead = [
  [
    "sheets:spreadsheet:readonly",
    "sheets:spreadsheet:read",
    "sheets:spreadsheet",
    "drive:drive:readonly",
    "drive:drive",
  ],
];

const feishuScopes = {
  "document.read": [["docx:document:readonly", "docx:document"]],
  "document.create": [["docx:document"]],
  "document.update": [["docx:document"]],
  "scopes.list": [],
  "drive.inspect": [["drive:drive.metadata:readonly", "drive:drive"]],
  "wiki.spaces": [["wiki:space:retrieve", "wiki:wiki:readonly", "wiki:wiki"]],
  "wiki.node.get": [["wiki:node:read", "wiki:wiki:readonly", "wiki:node:retrieve", "wiki:wiki"]],
  "wiki.nodes.list": [["wiki:node:retrieve", "wiki:wiki:readonly", "wiki:wiki"]],
  "base.get": [["base:app:read", "bitable:app:readonly", "bitable:app"]],
  "base.tables.list": [["base:table:read", "bitable:app:readonly", "bitable:app"]],
  "base.fields.list": [["base:field:read", "bitable:app:readonly", "bitable:app"]],
  "base.records.list": [["bitable:app:readonly", "bitable:app"]],
  "sheets.info": sheetsRead,
  "sheets.cells.read": sheetsRead,
  "calendar.events.list": calendarRead,
  "calendar.event.get": calendarRead,
  "calendar.events.search": calendarRead,
  "calendar.event.create": [
    ["calendar:calendar.event:create", "calendar:calendar"],
    ["calendar:calendar.event:update", "calendar:calendar"],
  ],
  "im.messages.list": [["im:message:readonly", "im:message", "im:message.history:readonly"]],
};

export function feishuOperationScopes(name: keyof typeof feishuScopes) {
  const groups = feishuScopes[name];
  return {
    requiredScopes: groups.map(([primary]) => primary),
    ...(groups.some((group) => group.length > 1) && { requiredScopeGroups: groups }),
  };
}
