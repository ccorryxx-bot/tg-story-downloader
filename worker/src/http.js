// JSON helpers + input validation for the dashboard API.

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function bad(message) {
  return json({ error: message }, 400);
}

// Thrown, not returned — every call site does `throw notFound()`.
export function notFound(what = "Not found") {
  return new HttpError(404, what);
}

export async function readJson(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("not an object");
    }
    return body;
  } catch {
    throw new HttpError(400, "Request body must be a JSON object");
  }
}

// Shared by every endpoint curl-check: gives back the parsed body and
// only the keys of allowed that are actually present.
// Merge an existing row with a PATCH body instead of demanding fields in it.
export async function pick(request, mode, allowed) {
  const body = await readJson(request);
  const out = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(body, key)) out[key] = body[key];
  }
  if (mode !== "patch" && Object.keys(out).length === 0) {
    throw new HttpError(400, `No updatable field (expected one of: ${allowed.join(", ")})`);
  }
  return out;
}

export function str(value, field, { required = false, max = 200, pattern = null } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${field} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `${field} is required`);
  if (trimmed.length > max) throw new HttpError(400, `${field} is too long (max ${max})`);
  if (pattern && trimmed && !pattern.test(trimmed)) {
    throw new HttpError(400, `${field} has an invalid format`);
  }
  return trimmed;
}

export function int(value, field, { min = -Infinity, max = Infinity, required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${field} is required`);
    return undefined;
  }
  const n = Number(value);
  if (!Number.isInteger(n)) throw new HttpError(400, `${field} must be an integer`);
  if (n < min || n > max) throw new HttpError(400, `${field} must be between ${min} and ${max}`);
  return n;
}

export function bool01(value, field) {
  if (value === undefined || value === null) return undefined;
  if (value === true || value === 1 || value === "1" || value === "true") return 1;
  if (value === false || value === 0 || value === "0" || value === "false") return 0;
  throw new HttpError(400, `${field} must be a boolean`);
}

export function oneOf(value, field, choices) {
  if (value === undefined || value === null) return undefined;
  if (!choices.includes(value)) {
    throw new HttpError(400, `${field} must be one of: ${choices.join(", ")}`);
  }
  return value;
}

export function idFromParam(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, "Not found");
  return id;
}

export const USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{2,31}$/;
export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
