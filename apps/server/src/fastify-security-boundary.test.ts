import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";

/** Synthetic framework boundaries for the audited Fastify patch; no production exploit claim. */
describe("Fastify security boundaries", () => {
  it("enforces boolean false request schemas instead of reaching the handler", async () => {
    const app = Fastify();
    let entered = false;
    app.get("/closed", { schema: { querystring: false } }, async () => {
      entered = true;
      return { allowed: true };
    });
    try {
      const response = await app.inject({ method: "GET", url: "/closed?anything=1" });
      expect(response.statusCode).toBe(400);
      expect(entered).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("preserves validated async-schema data when a payload contains value/error keys", async () => {
    const app = Fastify();
    app.post(
      "/validated",
      {
        schema: {
          body: {
            $async: true,
            type: "object",
            required: ["operation", "value"],
            properties: {
              operation: { const: "read" },
              value: { type: "object" },
              error: { type: "null" },
            },
            additionalProperties: false,
          },
        },
      },
      async (request) => request.body
    );
    const payload = {
      operation: "read",
      value: { operation: "synthetic-unvalidated-operation" },
      error: null,
    };
    try {
      const response = await app.inject({ method: "POST", url: "/validated", payload });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(payload);
    } finally {
      await app.close();
    }
  });

  it("does not dispatch malformed public URLs into an authenticated sibling fallback", async () => {
    const app = Fastify();
    let enteredPrivateFallback = false;
    app.register(
      async (scope) => {
        scope.get("/ping", async () => ({ public: true }));
        scope.setNotFoundHandler(async (_request, reply) =>
          reply.code(404).send({ public: "missing" })
        );
      },
      { prefix: "/public" }
    );
    app.register(
      async (scope) => {
        scope.get("/ping", async (_request, reply) => reply.code(401).send({ denied: true }));
        scope.setNotFoundHandler(
          {
            preHandler: async (_request: FastifyRequest, reply: FastifyReply) => {
              await reply.code(401).send({ denied: true });
            },
          },
          async (_request, reply) => {
            enteredPrivateFallback = true;
            return reply.send({ protectedFixture: "must never be public" });
          }
        );
      },
      { prefix: "/private" }
    );
    try {
      const response = await app.inject({ method: "DELETE", url: "/public/%ZZ" });
      expect(response.statusCode).toBe(400);
      expect(enteredPrivateFallback).toBe(false);
      expect(response.body).not.toContain("protectedFixture");
    } finally {
      await app.close();
    }
  });
});
