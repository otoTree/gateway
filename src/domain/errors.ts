export class PublicApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

export function publicErrorBody(error: PublicApiError, requestId: string) {
  return {
    error: {
      message: error.message,
      type: "api_error",
      code: error.code,
      request_id: requestId,
      details: error.details ?? undefined
    }
  };
}
