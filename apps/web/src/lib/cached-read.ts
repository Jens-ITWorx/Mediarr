import type { UseQueryResult } from "@tanstack/react-query";
import { ApiRequestError } from "./api.js";

export function isReadAccessRefusal(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 401 || error.status === 403);
}

/** Keep a previous snapshot only when the read failed because availability is temporary. */
export function canRetainCachedQueryData(error: unknown): boolean {
  if (error instanceof ApiRequestError)
    return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600);
  return error instanceof TypeError;
}

/** Present refused/invalid cached reads as unavailable without destroying the query's retry state. */
export function withReadableQueryData<T, E>(query: UseQueryResult<T, E>): UseQueryResult<T, E> {
  if (query.isError && !canRetainCachedQueryData(query.error))
    return { ...query, data: undefined, isLoadingError: true, isRefetchError: false };
  return query;
}
