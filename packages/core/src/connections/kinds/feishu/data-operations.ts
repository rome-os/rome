import { z } from "zod";
import {
  failed,
  number,
  operation,
  pageOf,
  pageParams,
  pagination,
  text,
  token,
} from "./operation.js";

export const scopesList = operation(
  "scopes.list",
  "List the permissions (scopes) of the connected Feishu app, each with whether it is granted, in Feishu's own numbers.",
  z.strictObject({}),
  function* (_, request) {
    const { scopes } = yield* request(
      { method: "GET", url: "/open-apis/application/v6/scopes" },
      z.object({
        scopes: z.array(
          z.object({ scope_name: z.string(), grant_status: z.int(), scope_type: text }),
        ),
      }),
    );
    return {
      scopes: scopes.map((s) => ({
        scopeName: s.scope_name,
        grantStatus: s.grant_status,
        scopeType: s.scope_type,
      })),
      checkedAt: new Date().toISOString(),
    };
  },
  {
    approvalPreview: {
      summary: "List Feishu app scopes",
      fields: [],
    },
  },
);

const wiki = "/open-apis/wiki/v2/spaces";
const bases = "/open-apis/bitable/v1/apps";
const appToken = token.describe(
  "The part of the Base's link after /base/. For a /wiki/ link, the objToken that feishu.wiki.node.get answers.",
);
const tableId = token.describe("From feishu.base.tables.list. Starts with tbl.");
const spreadsheetToken = token.describe(
  "The part of the spreadsheet's link after /sheets/. For a /wiki/ link, the objToken that feishu.wiki.node.get answers.",
);
const sheetInfo = "/open-apis/sheets/v3/spreadsheets";
const wikiNode = z.object({
  space_id: z.string(),
  node_token: z.string(),
  obj_token: z.string(),
  obj_type: z.string(),
  title: text,
  parent_node_token: text,
  has_child: z.boolean(),
});
function nodeInfo(n: z.infer<typeof wikiNode>) {
  return {
    spaceId: n.space_id,
    nodeToken: n.node_token,
    objToken: n.obj_token,
    objType: n.obj_type,
    title: n.title,
    parentNodeToken: n.parent_node_token,
    hasChild: n.has_child,
  };
}
const meta = z.object({
  doc_token: z.string(),
  doc_type: z.string(),
  title: text,
  owner_id: text,
  create_time: text,
  latest_modify_time: text,
  url: text,
});
const space = z
  .object({
    space_id: z.string(),
    name: text,
    description: text,
    space_type: text,
    visibility: text,
  })
  .transform((s) => ({
    spaceId: s.space_id,
    name: s.name,
    description: s.description,
    spaceType: s.space_type,
    visibility: s.visibility,
  }));
const table = z
  .object({ table_id: z.string(), name: text, revision: number })
  .transform((t) => ({ tableId: t.table_id, name: t.name, revision: t.revision }));
const field = z
  .object({
    field_id: z.string(),
    field_name: z.string(),
    type: z.number(),
    ui_type: text,
    is_primary: z.boolean().optional(),
  })
  .transform((f) => ({
    fieldId: f.field_id,
    fieldName: f.field_name,
    type: f.type,
    uiType: f.ui_type,
    isPrimary: f.is_primary,
  }));
const record = z.object({ record_id: z.string(), fields: z.record(z.string(), z.unknown()) });
const sheet = z.object({
  sheet_id: z.string(),
  title: text,
  index: number,
  hidden: z.boolean().optional(),
  grid_properties: z.object({ row_count: number, column_count: number }).optional(),
});

export const dataOperations = [
  operation(
    "drive.inspect",
    "Read the title, owner, times and link of one item in Feishu Drive.",
    z.strictObject({
      token: token.describe("The last part of the item's link."),
      type: z.enum([
        "doc",
        "docx",
        "sheet",
        "bitable",
        "wiki",
        "file",
        "folder",
        "mindnote",
        "slides",
      ]),
    }),
    function* (input, request) {
      const result = yield* request(
        {
          method: "POST",
          url: "/open-apis/drive/v1/metas/batch_query",
          data: {
            request_docs: [{ doc_token: input.token, doc_type: input.type }],
            with_url: true,
          },
        },
        z.object({
          metas: z.array(meta),
          failed_list: z.array(z.object({ token: z.string(), code: z.number() })).optional(),
        }),
      );
      const failure = result.failed_list?.find((f) => f.token === input.token);
      if (failure?.code === 970003) return yield* failed("provider_resource_denied");
      if (failure?.code === 970005) return yield* failed("provider_not_found");
      if (failure) return yield* failed("provider_unavailable", true);
      const m = result.metas[0];
      if (!m) return yield* failed("provider_not_found");
      return {
        token: m.doc_token,
        type: m.doc_type,
        title: m.title,
        ownerId: m.owner_id,
        createTime: m.create_time,
        latestModifyTime: m.latest_modify_time,
        url: m.url,
      };
    },
    {
      approvalPreview: {
        summary: "Inspect Feishu Drive item",
        fields: [
          { label: "Token", inputPointer: "/token" },
          { label: "Type", inputPointer: "/type" },
        ],
      },
    },
  ),
  operation(
    "wiki.spaces",
    "List the Feishu Wiki spaces the connected app may open.",
    z.strictObject(pagination(50)),
    function* (input, request) {
      return yield* request({ method: "GET", url: wiki, params: pageParams(input) }, pageOf(space));
    },
    {
      approvalPreview: {
        summary: "List Feishu Wiki spaces",
        fields: [],
      },
    },
  ),
  operation(
    "wiki.node.get",
    "Read what a Feishu Wiki page is: its space, and in objType and objToken the item it shows, such as a docx to read with feishu.document.read.",
    z.strictObject({ nodeToken: token.describe("The part of the page's link after /wiki/.") }),
    function* ({ nodeToken }, request) {
      const { node } = yield* request(
        { method: "GET", url: wiki + "/get_node", params: { token: nodeToken } },
        z.object({ node: wikiNode.extend({ node_type: text }) }),
      );
      return { ...nodeInfo(node), nodeType: node.node_type };
    },
    {
      approvalPreview: {
        summary: "Read Feishu Wiki node",
        fields: [{ label: "Node token", inputPointer: "/nodeToken" }],
      },
    },
  ),
  operation(
    "wiki.nodes.list",
    "List the pages at the top of a Feishu Wiki space, or under one page.",
    z.strictObject({
      spaceId: token.describe("From feishu.wiki.spaces."),
      parentNodeToken: token.optional().describe("The nodeToken of the page to look under."),
      ...pagination(50),
    }),
    function* (input, request) {
      return yield* request(
        {
          method: "GET",
          url: `${wiki}/${input.spaceId}/nodes`,
          params: { ...pageParams(input), parent_node_token: input.parentNodeToken },
        },
        pageOf(wikiNode.transform(nodeInfo)),
      );
    },
    {
      approvalPreview: {
        summary: "List Feishu Wiki nodes",
        fields: [
          { label: "Space ID", inputPointer: "/spaceId" },
          { label: "Parent node", inputPointer: "/parentNodeToken" },
        ],
      },
    },
  ),
  operation(
    "base.get",
    "Read a Feishu Base's name and time zone.",
    z.strictObject({ appToken }),
    function* ({ appToken }, request) {
      const { app } = yield* request(
        { method: "GET", url: `${bases}/${appToken}` },
        z.object({
          app: z.object({ app_token: z.string(), name: text, revision: number, time_zone: text }),
        }),
      );
      return {
        appToken: app.app_token,
        name: app.name,
        revision: app.revision,
        timeZone: app.time_zone,
      };
    },
    {
      approvalPreview: {
        summary: "Read Feishu Base metadata",
        fields: [{ label: "Base token", inputPointer: "/appToken" }],
      },
    },
  ),
  operation(
    "base.tables.list",
    "List the tables of a Feishu Base.",
    z.strictObject({ appToken, ...pagination(100) }),
    function* (input, request) {
      return yield* request(
        { method: "GET", url: `${bases}/${input.appToken}/tables`, params: pageParams(input) },
        pageOf(table),
      );
    },
    {
      approvalPreview: {
        summary: "List Feishu Base tables",
        fields: [{ label: "Base token", inputPointer: "/appToken" }],
      },
    },
  ),
  operation(
    "base.fields.list",
    "List the fields (columns) of a Feishu Base table.",
    z.strictObject({ appToken, tableId, ...pagination(100) }),
    function* (input, request) {
      return yield* request(
        {
          method: "GET",
          url: `${bases}/${input.appToken}/tables/${input.tableId}/fields`,
          params: pageParams(input),
        },
        pageOf(field),
      );
    },
    {
      approvalPreview: {
        summary: "List Feishu Base fields",
        fields: [
          { label: "Base token", inputPointer: "/appToken" },
          { label: "Table ID", inputPointer: "/tableId" },
        ],
      },
    },
  ),
  operation(
    "base.records.list",
    "List the records (rows) of a Feishu Base table, or of one of its views.",
    z.strictObject({
      appToken,
      tableId,
      viewId: token.optional().describe("Starts with vew. It is in the link after view=."),
      ...pagination(200),
    }),
    function* (input, request) {
      const page = yield* request(
        {
          method: "GET",
          url: `${bases}/${input.appToken}/tables/${input.tableId}/records`,
          params: { ...pageParams(input), view_id: input.viewId },
        },
        z.object({
          items: z.array(record),
          has_more: z.boolean(),
          page_token: text,
          total: number,
        }),
      );
      return {
        items: page.items.map((r) => ({ recordId: r.record_id, fields: r.fields })),
        total: page.total,
        hasMore: page.has_more,
        pageToken: page.page_token,
      };
    },
    {
      approvalPreview: {
        summary: "List Feishu Base records",
        fields: [
          { label: "Base token", inputPointer: "/appToken" },
          { label: "Table ID", inputPointer: "/tableId" },
          { label: "View ID", inputPointer: "/viewId" },
        ],
      },
    },
  ),
  operation(
    "sheets.info",
    "Read a Feishu spreadsheet's title and its sheets, with their ids and sizes.",
    z.strictObject({ spreadsheetToken }),
    function* ({ spreadsheetToken }, request) {
      const url = `${sheetInfo}/${spreadsheetToken}`;
      const { spreadsheet } = yield* request(
        { method: "GET", url },
        z.object({ spreadsheet: z.object({ title: text, url: text }) }),
      );
      const { sheets } = yield* request(
        { method: "GET", url: url + "/sheets/query" },
        z.object({ sheets: z.array(sheet) }),
      );
      return {
        spreadsheetToken,
        title: spreadsheet.title,
        url: spreadsheet.url,
        sheets: sheets.map((s) => ({
          sheetId: s.sheet_id,
          title: s.title,
          index: s.index,
          hidden: s.hidden,
          rowCount: s.grid_properties?.row_count,
          columnCount: s.grid_properties?.column_count,
        })),
      };
    },
    {
      approvalPreview: {
        summary: "Read Feishu spreadsheet metadata",
        fields: [{ label: "Spreadsheet token", inputPointer: "/spreadsheetToken" }],
      },
    },
  ),
  operation(
    "sheets.cells.read",
    "Read the cells of a range in one sheet of a Feishu spreadsheet.",
    z.strictObject({
      spreadsheetToken,
      sheetId: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,64}$/)
        .describe("From feishu.sheets.info."),
      range: z
        .string()
        .regex(/^[A-Za-z]{1,4}[0-9]{1,7}(:[A-Za-z]{1,4}[0-9]{1,7})?$/)
        .describe("Such as A1:D20, without the sheet."),
    }),
    function* ({ spreadsheetToken, sheetId, range }, request) {
      const result = yield* request(
        {
          method: "GET",
          url: `/open-apis/sheets/v2/spreadsheets/${spreadsheetToken}/values/${encodeURIComponent(sheetId + "!" + range)}`,
          params: { valueRenderOption: "ToString", dateTimeRenderOption: "FormattedString" },
        },
        z.object({
          revision: number,
          valueRange: z.object({
            range: text,
            revision: number,
            values: z.array(z.array(z.unknown())),
          }),
        }),
      );
      return {
        spreadsheetToken,
        sheetId,
        range,
        resolvedRange: result.valueRange.range,
        revision: result.revision ?? result.valueRange.revision,
        values: result.valueRange.values,
      };
    },
    {
      approvalPreview: {
        summary: "Read Feishu spreadsheet cells",
        fields: [
          { label: "Spreadsheet token", inputPointer: "/spreadsheetToken" },
          { label: "Sheet ID", inputPointer: "/sheetId" },
          { label: "Range", inputPointer: "/range" },
        ],
      },
    },
  ),
];
