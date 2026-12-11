import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository, IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { createMusicArtistLinkService } from "./services/musicArtistLink.js";
import { createUser } from "./services/users.js";
import { sql } from "@mediarr/database";
const dialects = await testDialects();
for (const d of dialects)
  describe(`reviewed artist links [${d.name}]`, () => {
    async function fixture() {
      const ctx = await d.create(),
        db = ctx.handle.db,
        music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: "Existing artist", monitored: false });
      const actor = await createUser(db, {
        username: "fixture-admin",
        password: "Synthetic-link-fixture-2026!",
        role: "admin",
      });
      const source = {
        mbid: randomUUID(),
        name: "Selected source",
        sortName: "Selected source",
        country: "GB",
        type: "Person",
        disambiguation: "Owned fixture",
        releaseGroups: ["Sample album"],
      };
      return { ...ctx, db, music, artistId, source, actor };
    }
    it("links existingidentity withprovenance and idempotentreplay withoutchangingalbums ormonitoring", async () => {
      const f = await fixture();
      try {
        await f.music.addAlbum(f.artistId, { title: "Existing album", tracks: [] });
        const service = createMusicArtistLinkService(f.db, async () => f.source),
          preview = await service.preview(f.artistId, f.source.mbid);
        expect(preview.localAlbums).toEqual(["Existing album"]);
        expect(
          await service.apply(f.artistId, f.source.mbid, preview.fingerprint, f.actor.id)
        ).toMatchObject({ linked: true, alreadyLinked: false });
        expect(
          await service.apply(f.artistId, f.source.mbid, preview.fingerprint, f.actor.id)
        ).toMatchObject({ alreadyLinked: true });
        expect(await f.db.selectFrom("artists").selectAll().execute()).toHaveLength(1);
        expect(await f.db.selectFrom("album_groups").selectAll().execute()).toHaveLength(1);
        expect(await f.db.selectFrom("jobs").selectAll().execute()).toHaveLength(0);
        expect(
          await new MetadataRepository(f.db).getField(f.artistId, "musicbrainzArtistLink")
        ).toMatchObject({ locked: true, value: { mbid: f.source.mbid, reviewedBy: f.actor.id } });
        expect(
          await f.db.selectFrom("artists").select(["name", "monitored"]).executeTakeFirst()
        ).toEqual({ name: "Existing artist", monitored: 0 });
      } finally {
        await f.cleanup();
      }
    });
    it("rejects stale localorprovider review and never overwrites anexistinglink", async () => {
      const f = await fixture();
      try {
        const service = createMusicArtistLinkService(f.db, async () => f.source);
        const preview = await service.preview(f.artistId, f.source.mbid);
        f.source.disambiguation = "Changed source";
        await expect(
          service.apply(f.artistId, f.source.mbid, preview.fingerprint, f.actor.id)
        ).rejects.toMatchObject({ statusCode: 409 });
        const fresh = await service.preview(f.artistId, f.source.mbid);
        await f.db
          .updateTable("artists")
          .set({ name: "Changed local" })
          .where("identity_id", "=", f.artistId)
          .execute();
        await expect(
          service.apply(f.artistId, f.source.mbid, fresh.fingerprint, f.actor.id)
        ).rejects.toMatchObject({ statusCode: 409 });
        await new IdentityRepository(f.db).setExternalAlias(f.artistId, {
          provider: "musicbrainz",
          namespace: "artist",
          value: randomUUID(),
        });
        await expect(service.preview(f.artistId, f.source.mbid)).rejects.toMatchObject({
          statusCode: 409,
        });
      } finally {
        await f.cleanup();
      }
    });
    it("serializes two artists racing for the same sourceidentity", async () => {
      const f = await fixture();
      try {
        const other = await f.music.createArtist({ name: "Other artist", monitored: false }),
          service = createMusicArtistLinkService(f.db, async () => f.source);
        const a = await service.preview(f.artistId, f.source.mbid),
          b = await service.preview(other, f.source.mbid);
        const results = await Promise.allSettled([
          service.apply(f.artistId, f.source.mbid, a.fingerprint, f.actor.id),
          service.apply(other, f.source.mbid, b.fingerprint, f.actor.id),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(
          await f.db
            .selectFrom("external_aliases")
            .selectAll()
            .where("value", "=", f.source.mbid)
            .execute()
        ).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    });
    it.each(["demoted", "disabled"])(
      "rejects an actor %s during provider lookup without adopting identity",
      async (kind) => {
        const f = await fixture();
        let drift = false;
        const service = createMusicArtistLinkService(f.db, async () => {
          if (drift)
            await f.db
              .updateTable("users")
              .set(
                kind === "demoted" ? { role: "user" } : { disabled_at: new Date().toISOString() }
              )
              .where("id", "=", f.actor.id)
              .execute();
          return f.source;
        });
        try {
          const preview = await service.preview(f.artistId, f.source.mbid);
          const settings = await f.db.selectFrom("app_settings").selectAll().execute();
          drift = true;
          await expect(
            service.apply(f.artistId, f.source.mbid, preview.fingerprint, f.actor.id)
          ).rejects.toMatchObject({ statusCode: 403 });
          expect(await f.db.selectFrom("external_aliases").selectAll().execute()).toEqual([]);
          expect(
            await new MetadataRepository(f.db).getField(f.artistId, "musicbrainzArtistLink")
          ).toBeNull();
          expect(await f.db.selectFrom("app_settings").selectAll().execute()).toEqual(settings);
        } finally {
          await f.cleanup();
        }
      }
    );
    if (d.name === "sqlite")
      it.each(["alias", "provenance"])(
        "rolls back identity adoption after actor drift during %s write",
        async (stage) => {
          const f = await fixture();
          try {
            const service = createMusicArtistLinkService(f.db, async () => f.source);
            const preview = await service.preview(f.artistId, f.source.mbid);
            const settings = await f.db.selectFrom("app_settings").selectAll().execute();
            const table = stage === "alias" ? "external_aliases" : "metadata_fields";
            await sql
              .raw(
                `create trigger fixture_link_actor_drift after insert on ${table} begin update users set disabled_at='fixture' where username='fixture-admin'; end`
              )
              .execute(f.db);
            await expect(
              service.apply(f.artistId, f.source.mbid, preview.fingerprint, f.actor.id)
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(await f.db.selectFrom("external_aliases").selectAll().execute()).toEqual([]);
            expect(
              await new MetadataRepository(f.db).getField(f.artistId, "musicbrainzArtistLink")
            ).toBeNull();
            expect(await f.db.selectFrom("app_settings").selectAll().execute()).toEqual(settings);
            expect(
              (
                await f.db
                  .selectFrom("users")
                  .select("disabled_at")
                  .where("id", "=", f.actor.id)
                  .executeTakeFirstOrThrow()
              ).disabled_at
            ).toBeNull();
          } finally {
            await f.cleanup();
          }
        }
      );
  });
