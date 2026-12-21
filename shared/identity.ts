export const identityText = (origin: string, nonce: string, root: string, pk: string) =>
  JSON.stringify(["doroko-session-v1", origin, nonce, root, pk]);
export const creationText = (origin: string, nonce: string, locator: string, wrapped: unknown, inbox: unknown, claim?: string) =>
  JSON.stringify(["doroko-create-v1", origin, nonce, locator, wrapped, inbox, claim ?? null]);
