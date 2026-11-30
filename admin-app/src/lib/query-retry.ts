import { ApiError } from "./api-client";

/**
 * The admin app's read retry: a 404 is a settled answer (a record that is gone, a feature that is
 * off for this deployment), so no retry helps; any other failure is retried once.
 */
export function retryUnlessNotFound(failureCount: number, error: Error): boolean {
  return !(error instanceof ApiError && error.status === 404) && failureCount < 1;
}
