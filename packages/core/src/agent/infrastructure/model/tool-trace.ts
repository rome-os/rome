/** A replay can omit the action name, and a bare name is resolved through instance-specific legacy bindings. */
export function mayReturnComputerScreenshot(input: unknown): boolean {
  const action = (input as { action_name?: unknown } | null)?.action_name;
  return (
    typeof action !== "string" || !action.includes(":") || action.trim() === "system:use_computer"
  );
}

export function omitInlineImages(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitInlineImages);
  if (!value || typeof value !== "object") return value;
  const fields = { ...(value as Record<string, unknown>) };
  const source = fields.source as { data?: unknown } | null;
  if (
    (fields.type === "image" &&
      (typeof fields.data === "string" || typeof source?.data === "string")) ||
    (fields.type === "inputImage" &&
      typeof fields.imageUrl === "string" &&
      fields.imageUrl.startsWith("data:"))
  ) {
    if (typeof fields.data === "string") {
      delete fields.data;
      delete fields.mimeType;
    }
    if (typeof source?.data === "string") {
      const {
        data: _data,
        type: _type,
        media_type: _mime,
        ...rest
      } = fields.source as Record<string, unknown>;
      if (Object.keys(rest).length) fields.source = rest;
      else delete fields.source;
    }
    if (fields.type === "inputImage") delete fields.imageUrl;
    fields.type = "text";
    fields.text = "[image omitted]";
  }
  return Object.fromEntries(
    Object.entries(fields).map(([field, child]) => [field, omitInlineImages(child)]),
  );
}
