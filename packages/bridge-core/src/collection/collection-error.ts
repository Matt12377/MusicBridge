export class CollectionError extends Error {
  constructor(readonly code: 'INVENTORY_CONFLICT' | 'INVENTORY_UNAVAILABLE', message: string) { super(message); }
}
