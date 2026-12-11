/** Shared conflict primitive: importing it must not initialize policy or representation services. */
export class PolicyWriteConflict extends Error {
  readonly statusCode = 409;
  constructor(message = "Policy changed or is being edited; retry the complete reviewed operation.", options?: ErrorOptions) {
    super(message, options);
    this.name = "PolicyWriteConflict";
  }
}
