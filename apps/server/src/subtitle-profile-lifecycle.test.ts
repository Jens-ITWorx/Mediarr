import Fastify, { type FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { registerSubtitleProfileRoutes } from "./routes/subtitleProfiles.js";

const body = {
  name: "English",
  requirements: [
    { language: "EN", forced: "also", hearingImpaired: "only", minScore: 30, cutoffScore: 85 },
  ],
  audioExclusions: ["EN"],
  equivalences: { EN: ["en-US", "en-GB"], fr: [] },
};
for (const dialect of await testDialects())
  describe(`subtitle profile lifecycle [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let app: ReturnType<typeof Fastify>;
    beforeEach(async () => {
      ctx = await dialect.create();
      app = Fastify();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      app.decorateRequest("sessionUser", null);
      app.addHook("onRequest", async (req: FastifyRequest) => {
        req.sessionUser =
          req.headers["x-role"] === "anonymous"
            ? null
            : {
                id: "fixture",
                username: "fixture",
                role: req.headers["x-role"] === "user" ? "user" : "admin",
              };
      });
      registerSubtitleProfileRoutes(app, ctx.handle.db);
      await app.ready();
    });
    afterEach(async () => {
      await app.close();
      await ctx.cleanup();
    });
    const create = async () => {
      const response = await app.inject({
        method: "POST",
        url: "/subtitles/profiles",
        payload: body,
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json() as { id: string; revision: string };
    };
    it("persists full requirements, edits in place with assignments intact, and clones saved policy", async () => {
      const created = await create();
      const db = ctx.handle.db;
      const before = await db
        .selectFrom("language_profiles")
        .selectAll()
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
      const assigned = await new RepresentationProfileRepository(db).create({
        name: "Subtitle assignment",
        domain: "movie",
        slots: [
          {
            key: "default",
            label: "Main",
            qualityProfileId: null,
            rootFolderId: null,
            clientTag: null,
            required: true,
            lifecycle: {
              subtitlesEnabled: true,
              subtitleProfileId: created.id,
              publishToMediaServer: false,
              publishToTdarr: false,
              retention: { mode: "keep", minimumAgeDays: 30 },
            },
          },
        ],
      });
      const assignmentBefore = await db
        .selectFrom("representation_profiles")
        .selectAll()
        .where("id", "=", assigned)
        .executeTakeFirstOrThrow();
      const changed = await app.inject({
        method: "PUT",
        url: `/subtitles/profiles/${created.id}`,
        payload: {
          ...body,
          name: "Updated",
          expectedRevision: created.revision,
          requirements: [
            {
              language: "nl",
              forced: "only",
              hearingImpaired: "no",
              minScore: 20,
              cutoffScore: 80,
            },
          ],
        },
      });
      expect(changed.statusCode, changed.body).toBe(200);
      expect(changed.json().revision).not.toBe(created.revision);
      const after = await db
        .selectFrom("language_profiles")
        .selectAll()
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
      expect(after.created_at).toBe(before.created_at);
      expect(JSON.parse(after.audio_exclusions)).toEqual(["en"]);
      expect(JSON.parse(after.equivalences)).toEqual({ en: ["en-us", "en-gb"], fr: [] });
      expect(JSON.parse(after.requirements)[0]).toMatchObject({
        language: "nl",
        minScore: 20,
        cutoffScore: 80,
      });
      expect(
        await db
          .selectFrom("representation_profiles")
          .selectAll()
          .where("id", "=", assigned)
          .executeTakeFirstOrThrow()
      ).toEqual(assignmentBefore);
      const cloned = await app.inject({
        method: "POST",
        url: `/subtitles/profiles/${created.id}/clone`,
        payload: { name: "Clone", expectedRevision: changed.json().revision },
      });
      expect(cloned.statusCode, cloned.body).toBe(201);
      expect(cloned.json().id).not.toBe(created.id);
      const cloneRow = await db
        .selectFrom("language_profiles")
        .selectAll()
        .where("id", "=", cloned.json().id)
        .executeTakeFirstOrThrow();
      expect(cloneRow.requirements).toBe(after.requirements);
      expect(cloneRow.equivalences).toBe(after.equivalences);
      const listed = (await app.inject({ url: "/subtitles/profiles" })).json().profiles;
      expect(listed.find((item: { id: string }) => item.id === created.id)).toMatchObject({
        revision: changed.json().revision,
        isDefault: true,
      });
    });
    it("rejects stale edits and clones, including competing edits from one revision", async () => {
      const created = await create();
      const requests = await Promise.all(
        ["One", "Two"].map((name) =>
          app.inject({
            method: "PUT",
            url: `/subtitles/profiles/${created.id}`,
            payload: { ...body, name, expectedRevision: created.revision },
          })
        )
      );
      expect(requests.map((result) => result.statusCode).sort()).toEqual([200, 409]);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/subtitles/profiles/${created.id}/clone`,
            payload: { name: "Stale", expectedRevision: created.revision },
          })
        ).statusCode
      ).toBe(409);
      expect(
        await ctx.handle.db.selectFrom("language_profiles").selectAll().execute()
      ).toHaveLength(1);
    });
    it("keeps create compatibility and rejects invalid scores, languages and requirements", async () => {
      const simple = await app.inject({
        method: "POST",
        url: "/subtitles/profiles",
        payload: { name: "Simple", requirements: [{ language: "en" }] },
      });
      expect(simple.statusCode, simple.body).toBe(201);
      const invalid = [
        { ...body, requirements: [{ language: "en", cutoffScore: 1001 }] },
        { ...body, requirements: [{ language: "en", cutoffScore: -1 }] },
        { ...body, requirements: [{ language: "en", minScore: 90, cutoffScore: 80 }] },
        { ...body, requirements: [{ language: "x" }] },
        { ...body, requirements: [{ language: "en" }, { language: "EN" }] },
        { ...body, equivalences: { en: ["invalid language"] } },
        { ...body, equivalences: { en: ["en-us"], EN: ["en-gb"] } },
        { ...body, audioExclusions: ["x"] },
        { ...body, requirements: Array.from({ length: 65 }, () => ({ language: "en" })) },
      ];
      for (const payload of invalid)
        expect(
          (await app.inject({ method: "POST", url: "/subtitles/profiles", payload })).statusCode
        ).toBe(400);
      expect(
        await ctx.handle.db.selectFrom("language_profiles").selectAll().execute()
      ).toHaveLength(1);
    });
    it("requires an administrator and a revision for edits and clones", async () => {
      const created = await create();
      for (const role of ["anonymous", "user"]) {
        for (const [method, url, payload] of [
          ["POST", "/subtitles/profiles", body],
          [
            "PUT",
            `/subtitles/profiles/${created.id}`,
            { ...body, expectedRevision: created.revision },
          ],
          [
            "POST",
            `/subtitles/profiles/${created.id}/clone`,
            { name: "Clone", expectedRevision: created.revision },
          ],
        ] as const)
          expect(
            (await app.inject({ method, url, payload, headers: { "x-role": role } })).statusCode
          ).toBe(role === "anonymous" ? 401 : 403);
      }
      expect(
        (
          await app.inject({
            method: "PUT",
            url: `/subtitles/profiles/${created.id}`,
            payload: body,
          })
        ).statusCode
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/subtitles/profiles/${created.id}/clone`,
            payload: { name: "Clone" },
          })
        ).statusCode
      ).toBe(400);
    });
    it("projects legacy score defaults without writes and allows non-percent scores", async () => {
      const created = await create();
      const db = ctx.handle.db;
      await db
        .updateTable("language_profiles")
        .set({
          requirements: JSON.stringify([{ language: "en", forced: "no", hearingImpaired: "no" }]),
        })
        .where("id", "=", created.id)
        .execute();
      const before = await db
        .selectFrom("language_profiles")
        .selectAll()
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
      const listed = (await app.inject({ url: "/subtitles/profiles" })).json().profiles[0];
      expect(listed.requirements[0]).toMatchObject({ minScore: 0, cutoffScore: 70 });
      expect(
        await db
          .selectFrom("language_profiles")
          .selectAll()
          .where("id", "=", created.id)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
      const cloned = await app.inject({
        method: "POST",
        url: `/subtitles/profiles/${created.id}/clone`,
        payload: { name: "Legacy clone", expectedRevision: listed.revision },
      });
      expect(cloned.statusCode, cloned.body).toBe(201);
      const cloneRow = await db
        .selectFrom("language_profiles")
        .selectAll()
        .where("id", "=", cloned.json().id)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(cloneRow.requirements)[0]).toMatchObject({ minScore: 0, cutoffScore: 70 });
      const points = await app.inject({
        method: "PUT",
        url: `/subtitles/profiles/${created.id}`,
        payload: {
          ...body,
          expectedRevision: listed.revision,
          requirements: [{ language: "en", minScore: 110, cutoffScore: 170 }],
        },
      });
      expect(points.statusCode, points.body).toBe(200);
    });
  });
