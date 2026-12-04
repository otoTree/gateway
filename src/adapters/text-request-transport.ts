import { Agent } from "undici";
// The abort signal bounds headers and the complete body to one request budget.
export const textDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
