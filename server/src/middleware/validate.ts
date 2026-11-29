import type { NextFunction, Request, Response } from "express";
import type { z } from "zod";

/**
 * A client error whose message is safe to show. The global error handler turns it into
 * `{ error: message }` with this status.
 */
export class HttpError extends Error {
  status: number;
  expose = true;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function describeIssue(issue: z.core.$ZodIssue) {
  const path = issue.path.map(String).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

// Validate request input against a schema; throws a 400 HttpError describing the first problem
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data ?? {});
  if (!result.success) throw new HttpError(describeIssue(result.error.issues[0]));
  return result.data;
}

// Route params are database ids (cuids) or Discord snowflakes. Anything else can't match a
// row, so it's answered with the same 404 as a missing or foreign one.
const ID = /^[A-Za-z0-9_-]{1,64}$/;
export function validIdParam(_req: Request, res: Response, next: NextFunction, value: string) {
  if (!ID.test(value)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  next();
}
