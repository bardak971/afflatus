import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId, now } from "../src/db";
import { newAssetRow } from "../src/media";
import { BIN_MS, sweep } from "../src/sweep";
import { makeApp, type TestApp } from "./helpers";

/**
 * The bin is the user's decision: a take removed from its clip and binned is erased once its bin time is up, even though
 * a step of the timeline's Undo names it. Only a recent step (within the bin time) still holds it. The sweep drops the
 * step that named it and every older one of that timeline, so that no Undo brings a clip back without its take.
 */

let t: TestApp;
beforeEach(async () => {
  t = await makeApp();
});
afterEach(() => t.close());

const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const inj = (method: string, url: string, payload?: unknown) => t.app.inject({ method: method as "POST", url, payload: payload as object });
const call = async (method: string, url: string, payload?: unknown) => {
  const res = await inj(method, url, payload);
  if (res.statusCode >= 400) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
  return res.json();
};

async function video() {
  const id = newId();
  const key = `assets/${id.slice(0, 2)}/${id}.mp4`;
  await t.services.storage.put(key, new Uint8Array([1]));
  await t.db.insertInto("assets").values(newAssetRow({
    id, kind: "video", origin: "generated", name: "zz-test", file_key: key, thumb_key: null, mime: "video/mp4", bytes: 1,
    width: 480, height: 854, duration_ms: 4000, fps: 24, has_sound: 0, folder_id: null, generation_id: null, kept_at: now(),
  })).execute();
  return id;
}
/** A take landed on the clip, as a render's would, playing. */
async function takeFor(clipId: string) {
  const asset = await video();
  const take = newId();
  await t.db.insertInto("takes").values({ id: take, clip_id: clipId, asset_id: asset, head_ms: 0, tail_ms: 0, trim_start_ms: 0, trim_end_ms: 0, prev_take_id: null, prev_at_ms: null, next_take_id: null, next_at_ms: null, finished_from: null, created_at: now() } as never).execute();
  await t.db.updateTable("clips").set({ take_id: take }).where("id", "=", clipId).execute();
  return { take, asset };
}
const row = (id: string) => t.db.selectFrom("assets").selectAll().where("id", "=", id).executeTakeFirst();
const steps = async (tl: string) => (await t.db.selectFrom("timeline_history").select(["label", "created_at"]).where("timeline_id", "=", tl).orderBy("seq").execute()).map((r) => r.label);
const age = (tl: string, ms: number) => t.db.updateTable("timeline_history").set({ created_at: ago(ms) }).where("timeline_id", "=", tl).execute();

/** A timeline with one clip and two takes: `kept` plays, `gone` was removed from the clip and binned `binnedAgo`. */
async function removedAndBinned(binnedAgo: number) {
  const tl = (await call("POST", "/api/timelines", { name: "zz-test bin undo" })).id as string;
  const clip = (await call("POST", `/api/timelines/${tl}/clips`, { recipe: "h3.video" })).clip as string;
  const gone = await takeFor(clip);
  const kept = await takeFor(clip);
  await call("DELETE", `/api/takes/${gone.take}`);
  // nothing plays it now: the bin takes it
  expect((await inj("DELETE", `/api/assets/${gone.asset}`)).statusCode).toBe(200);
  await t.db.updateTable("assets").set({ deleted_at: ago(binnedAgo) }).where("id", "=", gone.asset).execute();
  return { tl, clip, gone, kept };
}

describe("the sweep and a timeline's Undo", () => {
  it("erases a binned take an Undo step older than the bin time names, and drops that step and the older ones: Undo still works", async () => {
    const { tl, clip, gone, kept } = await removedAndBinned(BIN_MS + HOUR);
    const before = await steps(tl);
    expect(before.at(-1)).toBe("the take removed");
    await age(tl, BIN_MS + HOUR);
    // a change made since, recent: its step names the take that plays, not the one removed
    await call("PATCH", `/api/timelines/${tl}`, { name: "zz-test bin undo, renamed" });
    expect(await steps(tl)).toHaveLength(before.length + 1);

    expect(await sweep(t.db, t.services.storage)).toEqual({ binned: 0, erased: 1 });
    expect(await row(gone.asset)).toBeUndefined();
    // the step that named it went, with every one before it; the recent one stays
    expect(await steps(tl)).toHaveLength(1);
    const names = (await t.db.selectFrom("timeline_history").select("snapshot").where("timeline_id", "=", tl).execute()).map((r) => r.snapshot).join("");
    expect(names).not.toContain(gone.asset);

    // Undo takes the rename back, the clip still playing its take; then there is nothing left to undo
    await call("POST", `/api/timelines/${tl}/undo`);
    const after = await t.db.selectFrom("clips").select("take_id").where("id", "=", clip).executeTakeFirstOrThrow();
    expect(after.take_id).toBe(kept.take);
    expect((await t.db.selectFrom("takes").select("asset_id").where("clip_id", "=", clip).execute()).map((r) => r.asset_id)).toEqual([kept.asset]);
    expect((await inj("POST", `/api/timelines/${tl}/undo`)).statusCode).toBe(400);
    // and Redo puts the rename back
    await call("POST", `/api/timelines/${tl}/redo`);
    expect((await row(kept.asset))?.deleted_at).toBeNull();
  });

  it("keeps a binned take a recent Undo step names, past its bin time: that Undo brings it back", async () => {
    const { tl, clip, gone } = await removedAndBinned(BIN_MS + HOUR);
    expect(await sweep(t.db, t.services.storage)).toEqual({ binned: 0, erased: 0 });
    expect(await row(gone.asset)).toBeDefined();
    await call("POST", `/api/timelines/${tl}/undo`);
    expect((await t.db.selectFrom("takes").select("id").where("clip_id", "=", clip).execute()).map((r) => r.id)).toContain(gone.take);
    expect((await row(gone.asset))?.deleted_at).toBeNull();
  });

  it("never erases a take a clip plays, binned by mistake, however old the steps", async () => {
    const { tl, kept } = await removedAndBinned(BIN_MS + HOUR);
    await t.db.updateTable("assets").set({ deleted_at: ago(BIN_MS + HOUR) }).where("id", "=", kept.asset).execute();
    await age(tl, BIN_MS + HOUR);
    expect(await sweep(t.db, t.services.storage)).toEqual({ binned: 0, erased: 1 });
    expect(await row(kept.asset)).toBeDefined();
  });

  it("drops a Redo step that names what it erases, and the Redo steps beyond it", async () => {
    const tl = (await call("POST", "/api/timelines", { name: "zz-test bin redo" })).id as string;
    const clip = (await call("POST", `/api/timelines/${tl}/clips`, { recipe: "h3.video" })).clip as string;
    const gone = await takeFor(clip);
    const kept = await takeFor(clip);
    // a change undone: the Redo step names the clip's takes, the one not playing among them
    await call("PATCH", `/api/timelines/${tl}`, { name: "zz-test bin redo, renamed" });
    await call("POST", `/api/timelines/${tl}/undo`);
    expect((await inj("DELETE", `/api/assets/${gone.asset}`)).statusCode).toBe(200);
    await t.db.updateTable("assets").set({ deleted_at: ago(BIN_MS + HOUR) }).where("id", "=", gone.asset).execute();
    await t.db.updateTable("timeline_future").set({ created_at: ago(BIN_MS + HOUR) }).where("timeline_id", "=", tl).execute();
    await age(tl, BIN_MS + HOUR);
    expect(await sweep(t.db, t.services.storage)).toEqual({ binned: 0, erased: 1 });
    expect(await row(gone.asset)).toBeUndefined();
    expect(await t.db.selectFrom("timeline_future").select("id").where("timeline_id", "=", tl).execute()).toEqual([]);
    expect((await inj("POST", `/api/timelines/${tl}/redo`)).statusCode).toBe(400);
    expect((await t.db.selectFrom("clips").select("take_id").where("id", "=", clip).executeTakeFirstOrThrow()).take_id).toBe(kept.take);
  });

  it("the bin's Delete now follows the same rule: a recent step holds, an old one does not", async () => {
    const { tl, gone } = await removedAndBinned(HOUR);
    expect((await call("POST", "/api/storage/empty-bin", { ids: [gone.asset] })).erased).toBe(0);
    await age(tl, BIN_MS + HOUR);
    expect((await call("POST", "/api/storage/empty-bin", { ids: [gone.asset] })).erased).toBe(1);
    expect(await steps(tl)).toEqual([]);
  });
});
