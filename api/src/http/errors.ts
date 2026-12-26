import type { Response } from "express";
import type { ZodError } from "zod";

/** What a mutation handler produces. Anything outside 2xx rolls the transaction back. */
export interface HttpResult {
  status: number;
  body?: unknown;
}

export interface ValidationDetail {
  path: string;
  message: string;
}

export function validationError(details: ValidationDetail[]): HttpResult {
  return { status: 400, body: { error: "validation_error", details } };
}

export function fromZod(error: ZodError): HttpResult {
  return validationError(
    error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  );
}

export const unauthorized = (): HttpResult => ({ status: 401, body: { error: "unauthorized" } });
export const forbidden = (): HttpResult => ({ status: 403, body: { error: "forbidden" } });
export const notFound = (): HttpResult => ({ status: 404, body: { error: "not_found" } });
export const preconditionRequired = (): HttpResult => ({
  status: 428,
  body: { error: "precondition_required" },
});

export function sendResult(res: Response, result: HttpResult): void {
  res.status(result.status);
  if (result.body === undefined) res.end();
  else res.json(result.body);
}
