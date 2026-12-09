import { ApiError } from "./api-client";

const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404]);

/**
 * The admin app's read retry: client errors (400/401/403/404) are settled answers
 * (bad request, missing auth/permission, missing resource, feature off), so no retry helps;
 * any other failure is retried once.
 */
export function retryUnlessNotFound(failureCount: number, error: Error): boolean {
  return !(error instanceof ApiError && NON_RETRYABLE_STATUSES.has(error.status)) && failureCount < 1;
}
