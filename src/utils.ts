import type { masterRequest } from "frame-master/server/request";
import type { JSX } from "react";

/**
 * Get the masterRequest from the arguments. in a function called as a dynamic server object.
 * @param args arguments
 * @returns masterRequest
 * @example
 * ```ts
 * export async function _ServerAction(arg1: string, arg2: number) {
 *   const request = getRequest(arguments);
 *   // Use the request object here
 * }
 * ```
 */
export function getRequest(args: IArguments): masterRequest {
  return Array.from(args).at(-1) as masterRequest;
}
