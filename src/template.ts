import { RequestError, type Channel } from "./domain.ts";

const FIELD = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ENTITIES[c]!);

export interface Template { subject: string; body: string }

/** Fails on a missing field, because "Hi undefined" is worse than an error. */
function fill(text: string, data: Record<string, unknown>, encode: (s: string) => string): string {
  return text.replace(FIELD, (_, key: string) => {
    const value = Object.hasOwn(data, key) ? data[key] : undefined;
    if (typeof value !== "string" && typeof value !== "number") throw new RequestError(422, `Template field "${key}" is missing or is not text`);
    return encode(String(value));
  });
}

export function render(template: Template, channel: Channel, data: Record<string, unknown>): Template {
  return {
    // A line break in a subject could inject extra email headers.
    subject: fill(template.subject, data, s => s.replace(/[\r\n]+/g, " ")),
    body: fill(template.body, data, channel === "email" ? escapeHtml : s => s),
  };
}
