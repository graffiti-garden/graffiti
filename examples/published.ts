// Accept millisecond timestamps until existing posts have been migrated.
export const publishedSchema = {
  type: ["string", "number"],
  format: "date-time",
} as const;

export type PublishedObject = { value: { published: string | number } };

export function publishedTime({ value }: PublishedObject) {
  return typeof value.published === "number"
    ? value.published
    : Date.parse(value.published);
}
