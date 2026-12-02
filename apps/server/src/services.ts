import { lockMachine } from "./lock-api";
import { Rented } from "./rented";
import { KeepAwake } from "./keepAwake";
import { Comfy, NO_COMFY_URL, type MachineComfy } from "./comfy";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import type { Db, DbKind } from "./db";
import type { LibraryChange } from "./events";
import { Downloads } from "./downloads";
import { ModelHashes } from "./modelHashes";
import { FaceReader } from "./faceFacts";
import { fillCivitai, settleAway, settlePending } from "./modelLibrary";
import { backfillUses } from "./modelUses";
import { PodFiles } from "./podFiles";
import { keepPacksTime, PodOutside } from "./podOutside";
import { knownFiles } from "./modelSets";
import { ShippedPresets, shippedPresetsDir } from "./presetFiles";
import { DEFAULT_QUEUE_OPTIONS, Queue, type QueueOptions } from "./queue";
import { podFetchOf } from "./queuePlan";
import { Registry } from "./registry";
import type { WildcardPlaces } from "./wildcardFiles";
import { folderLeftEmpty, readSettings, writeSettings, type Machine, type Settings } from "./settings";
import { comfyFolderOf } from "./modelDownload";
import { installNodePack } from "./nodePack";
import { Linked, RoutedStorage } from "./linked";
import { fillKeptBytes } from "./media";
import type { Storage } from "./storage";
import { keepOf, sweep } from "./sweep";
import { fold } from "./renders";
import type { InfoLookup } from "@afflatus/comfy";
import type { ModelInfo } from "@afflatus/core";
import { readJson } from "./queueModel";
import { Timelines } from "./timelines";
import { sweepIdleDrafts } from "./drafts";
import { tidyDb } from "./tidy";
import { Updates } from "./modelUpdates";
import { Precompute, type PrecomputeOptions } from "./precompute";
import { Notify } from "./notify";
import { Access } from "./access";
import { capHeld } from "./mcpRender";
import { huntMayDeploy } from "./mcpMachines";
import { downPodFiles } from "./filePlaces";
import { McpTokens } from "./mcpTokens";
import { WhereNow } from "./whatsOpen";
import { followComfyLogins } from "./comfyLogins";
import { stillRuns } from "./comfyAlive";
import { Hunt } from "./hunt";
import { OfficialSizes } from "./officialSizes";

/** Everything the routes need, built once at start (and once per test). */
export interface Services {
  db: Db;
  dbKind: DbKind;
  storage: Storage;
  /** Folders linked to a directory of the disk. */
  linked: Linked;
  /** The built-in recipes and the imported workflows. */
  registry: Registry;
  /** The first ComfyUI of the settings: the one the setup, downloads, node packs and "open in ComfyUI" talk to. A new one is made when its address changes. */
  comfy(): Promise<Comfy>;
  /** Every ComfyUI of the settings, the first first, each with its client (made again when its address changes). */
  machines(): Promise<MachineComfy[]>;
  /** The ComfyUI of this machine id; the first one for an id that is gone. */
  comfyOf(id: string | null | undefined): Promise<Comfy>;
  /**
   * The first ComfyUI's folder looked for, when none is set and it runs on this machine (modelDownload.ts comfyFolderOf):
   * found, it is saved and Afflatus's node pack written in. The settings as saved then; null when nothing was found or set.
   */
  comfyFolder(): Promise<Settings | null>;
  queue: Queue;
  timelines: Timelines;
  /** Model files being fetched into ComfyUI. */
  downloads: Downloads;
  /** Rented machines: pods on RunPod, read, started and stopped (rented.ts). */
  rented: Rented;
  /** What the user is told of on Telegram, Discord and in the browser (notify.ts). */
  notify: Notify;
  /** The optional password: the sessions, the limits, the reset codes (access.ts). */
  access: Access;
  /** Afflatus from outside: the MCP tokens and their activity (mcpTokens.ts), and where each device is in the app (whatsOpen.ts). */
  mcp: { tokens: McpTokens; where: WhereNow };
  /** The GPU hunt: a rented GPU deployed the moment one the user wants is free (hunt.ts). */
  hunt: Hunt;
  /** The model files rented pods are getting (podFiles.ts). */
  podFiles: PodFiles;
  /** The pods' time at work from outside Afflatus, for Queue › Costs (podOutside.ts). */
  podOutside: PodOutside;
  /** The presets that ship with Afflatus (the repository's `presets/` folder). */
  shippedPresets: ShippedPresets;
  /** Newer versions of the model files on Civitai. */
  updates: Updates;
  /** How large the families' official files are, by address (officialSizes.ts). */
  officialSizes: OfficialSizes;
  /** Every model file of this computer hashed once, and which site has it (modelHashes.ts). */
  hashes: ModelHashes;
  /** The faces of the kit's people's pictures read in the background, for the clearest to be sent first (faceFacts.ts). */
  faces: FaceReader | null;
  /** Where the wildcard files of `__name__` are read from (wildcardFiles.ts). */
  wildcards: WildcardPlaces;
  /** The first sweep done, which runs in the background from the start (the tests wait for it, so that it does not sweep what they set up). */
  started: Promise<void>;
  /** What the timeline editor reads of its clips, measured in the background once stored (null: off, as in most tests). */
  precompute: Precompute | null;
  close(): Promise<void>;
}

export async function createServices(
  db: Db, dbKind: DbKind, own: Storage, queueOptions: QueueOptions = DEFAULT_QUEUE_OPTIONS,
  /**
   * Where the shipped presets are read from: the repository's folder (or PRESETS_DIR) unless said otherwise; null for none. And
   * the data folder, where the downloads' state file is kept between runs. `firstSweepMs`: how long after this the start's
   * sweep runs (the server's start, 5 s: see start.ts); left out, at once. `keepAwake`: this PC is really asked not to sleep
   * while a pod works (keepAwake.ts), the server's start alone: a test or a script that makes services starts no OS process.
   */
  dirs: { shippedPresets?: string | null; dataDir?: string; precompute?: PrecomputeOptions | false; firstSweepMs?: number; keepAwake?: boolean } = {},
): Promise<Services> {
  // Afflatus's own files and the files of linked folders are read through the same door
  const storage = new RoutedStorage(own);
  const registry = new Registry(db);
  /** One client per machine id, made again when that machine's address changes; a machine taken out of the settings is closed. */
  const pool = new Map<string, Comfy>();
  registry.onChange = () => pool.forEach((c) => c.forgetScan());
  await registry.load();
  // what was read off the model files, parsed once: read again after something is written to it (a "models" event)
  let info: Promise<InfoLookup> | null = null;
  const infoOf = (): Promise<InfoLookup> => {
    info ??= (async () => {
      const rows = await db.selectFrom("model_info").select(["folder", "file", "info"]).execute();
      const known = new Map(rows.map((r) => [`${r.folder}/${r.file}`, readJson<ModelInfo>(r.info, {})]));
      return (folder: string, file: string) => known.get(`${folder}/${file}`);
    })();
    info.catch(() => {
      info = null;
    });
    return info;
  };
  const clientOf = (m: Machine): Comfy => {
    let c = pool.get(m.id);
    if (c?.url !== m.url) {
      c?.close();
      c = new Comfy(m.url, registry, m.token);
      c.overrides = async () => (await readSettings(db)).slotFiles;
      c.infoOf = infoOf;
      // every step's live preview kept, only while data/keep-previews exists: what the swap judge is measured on
      // (HANDOVER-swap-motion.md's sibling plan, 2026-10-19), never on in normal use
      if (dirs.dataDir) c.monitor.onStepPreview = keepPreview(join(dirs.dataDir, "keep-previews"));
      // added while it was off, or without a Test: its folder is looked for once it answers, not only when its address is
      // saved, so that the node pack goes in by itself (the pages read the settings again)
      const id = m.id;
      c.onFirstAnswer = () => void comfyFolder(id).then((saved) => saved && queue.events.emit("setup"), () => {});
      // started again (its container too, maybe): what a pod has by its own word is read on its lists, the files gone
      // fetched again (card #336); nothing for a machine of the user's own, which podFiles has nothing of
      c.onAgain = () => podFiles.recheck(id, false);
      pool.set(m.id, c);
    }
    // a token set, renewed or taken off goes with the next call; an open socket stays open (the lock let it in)
    c.client.token = m.token;
    // a machine of this PC's has its GPU's power read, for its renders' electricity; a rented pod is billed by the hour
    c.home = !m.rented;
    return c;
  };
  const machines = async (): Promise<MachineComfy[]> => {
    const s = await readSettings(db);
    for (const [id, c] of pool) {
      if (s.machines.some((m) => m.id === id)) continue;
      c.close();
      pool.delete(id);
    }
    return s.machines.map((machine) => ({ machine, comfy: clientOf(machine) }));
  };
  // with no machine at all (a new install before its first launch, a rented-only one with no pod), what asks "the first
  // ComfyUI" (a node list, a model folder) is given one at an address nothing listens on: it is told ComfyUI does not
  // answer, as with one that is off, and never reaches a ComfyUI the user did not add (one on 8188 they chose not to use)
  let nowhere: Comfy | null = null;
  const firstOf = (all: MachineComfy[]) => all[0]?.comfy ?? (nowhere ??= new Comfy(NO_COMFY_URL, registry));
  const comfy = async () => firstOf(await machines());
  const comfyOf = async (id: string | null | undefined) => {
    const all = await machines();
    return all.find((x) => x.machine.id === id)?.comfy ?? firstOf(all);
  };
  let looking: Promise<Settings | null> | null = null;
  const comfyFolder = (id?: string): Promise<Settings | null> => (looking ??= (async () => {
    const saved = await readSettings(db);
    const first = saved.machines[0];
    // a folder the user emptied (its ComfyUI on another computer, or kept out of it) is left so
    if (!first || first.rented || saved.comfyDir.trim() || folderLeftEmpty(first) || (id && first.id !== id)) return null;
    const found = await comfyFolderOf(clientOf(first).client, first.url).catch(() => null);
    if (!found) return null;
    // set by hand, or another address given, while ComfyUI was asked: that one stands
    const now = (await readSettings(db)).machines[0];
    if (now?.id !== first.id || now.url !== first.url || now.dir.trim()) return null;
    const written = await writeSettings(db, { comfyDir: found });
    // ComfyUI's folder set: Afflatus's node pack goes into its custom_nodes (ComfyUI loads it at its next start)
    await installNodePack(found).catch((err: Error) => console.warn(`[node-pack] not written: ${err.message}`));
    return written;
  })().finally(() => (looking = null)));
  // a pod's time at work queued in its ComfyUI from outside Afflatus, kept for Queue › Costs: used, not idle
  const podOutside = new PodOutside(db);
  // What the rented pods and the queue ask of the rest of the app is given at construction (RentedDeps, QueueDeps): none
  // can be left out, and none fails open. Some name what is made further down (the pods' files, the downloads, the
  // timelines, the services): they are called once the queue works. A pass that came before them would fail, be logged and
  // be tried again (queue.ts pump), never let through unchecked.
  // a rented pod that is not running takes no work, and its row says what it is and costs
  const rented = new Rented(db, async (id) => (await machines()).find((m) => m.machine.id === id)?.comfy ?? null, {
    tell: (kind, notice) => notify.say(kind, notice),
    // a pod whose run a token started (deploy_pod, start_pod) stops once that token's cap is reached, as at the app's caps
    // A token gone from the list (revoked a month ago, its activity let go) has no cap left to hold the pod to: counted as
    // reached, so that nothing keeps that pod billing (the user's own Start makes the run theirs again, rented.ts start)
    tokenCapped: async (id) => {
      const token = await services.mcp.tokens.get(id);
      return token === null || (await services.mcp.tokens.spentThisMonth(id)) >= token.spendCapCents / 100;
    },
    // a pod up and not locked is locked (its address is public)
    lockPod: (id) => lockMachine({ db, queue, machines }, id, { local: false, renew: false }),
    outsideTimed: (id) => podOutside.timing(id),
    // a deployed pod up: the files its deploy asked for come after what its jobs wait for; the ones left out never come
    onUp: (id, files, leaveOut) => {
      podFiles.leaveOut(id, leaveOut);
      podFiles.want(id, files.map(({ file, folder, url, civitai, size }) => ({ file, folder, ...(url ? { url } : {}), ...(civitai ? { civitai } : {}), ...(size ? { size } : {}) })), { tier: "ahead" });
    },
    forgetFiles: (id) => podFiles.forget(id),
    containerRestarted: (id, startedAt) => podFiles.recheck(id, true, startedAt),
    filesLeft: (id) => {
      const files = podFiles.view(id);
      const waiting = files.filter((f) => f.state === "next" || f.state === "fetching");
      return { left: waiting.length, total: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), waiting: waiting.map((f) => f.file), failed: files.filter((f) => f.state === "failed").map((f) => ({ file: f.file, error: f.error ?? "failed" })) };
    },
  });
  const UNDER_WAY = new Set(["starting", "downloading", "saving"]);
  // the wildcard files: the data folder's own, and the packs' of ComfyUI's folder as the settings say it now
  const wildcards: WildcardPlaces = { dataDir: dirs.dataDir ?? null, comfyDir: async () => (await readSettings(db)).comfyDir };
  const queue = new Queue(db, storage, machines, registry, queueOptions, {
    money: {
      unavailable: (id) => rented.unavailable(id),
      fitsBalance: (ms) => rented.fitsBalance(ms),
      balanceNeed: (machine, recipeId, renderMs, fetchMs) => rented.balanceNeed(machine, recipeId, renderMs, fetchMs),
      // a token with Spend has its jobs handed to a pod only while its cap has room (a money path: mcpRender.ts capHeld)
      capHeld: (rows) => capHeld(services, rows),
    },
    pods: {
      podFetch: podFetchOf(() => podFiles),
      // a job whose files a stopped pod holds waits for that pod, its row offering Start (filePlaces.ts, card #139)
      podsHold: async () => downPodFiles(services, (await readSettings(db)).machines),
      // with none of the user's machines listing a file, a pod on its way is still sent it: a render is not refused then
      podComing: async () => Boolean(services.hunt?.view().hunt) || (await readSettings(db)).pendingDeploys.length > 0,
      // a pod's row says the files it is getting
      rentedOf: (m) => {
        const row = rented.view(m);
        return row ? { ...row, files: podFiles.view(m.id), packs: podFiles.packsView(m.id), disk: podFiles.diskOf(m.id), again: podFiles.againOf(m.id) } : null;
      },
      // a ComfyUI of its own's row says the model files downloading into it (a set's Fill, a missing model's Download), as a
      // pod's are said: it is getting files, not idle
      downloadsOf: (m, first) =>
        downloads.list().filter((d) => UNDER_WAY.has(d.status) && (d.machine ? d.machine === m.id : first)).map((d) => ({
          file: d.file, folder: d.folder, state: d.status === "starting" ? "next" : "fetching", tier: "ahead", bytes: d.bytes, total: d.total, jobs: [],
        })),
      // a pod's ComfyUI found started again without its render (an older image's death): the pod is terminated as a crash
      podCrashed: (id, why) => rented.podCrashed(id, why),
      // a render lost on a deployed pod: its death asked of the pod before it goes again (a crash seen late was run again elsewhere)
      diedLate: (id) => rented.diedLate(id),
      // a ComfyUI that answers nothing while it renders: its process asked of (its port, its pod) before it is said offline or
      // its render lost; one still running is swamped, and its render followed on
      stillRuns: (m, memory) => stillRuns(m, (id) => rented.comfyRuns(id), memory),
    },
    packs: {
      // the node packs renders ask for are installed by each ComfyUI's Manager: one without it does without them (queuePacks.ts);
      // one that did not answer is not known to lack it (null), and its jobs wait for a real answer
      managerOf: async (comfy) => {
        const m = await downloads.manager(comfy);
        return m.unknown ? null : m.found;
      },
      // and a restart for them waits for the downloads that run in that ComfyUI's process
      downloadingIn: (comfy) => downloads.runsIn(comfy),
    },
    notices: {
      tell: (kind, notice) => notify.say(kind, notice),
      onOutside: (id, outside) => podOutside.note(id, outside),
      // the hunt is made once the services are: no summary before
      huntOf: (held) => services.hunt?.summary(held) ?? null,
    },
    // the timelines are made with the queue's events, after it
    get clips() {
      return timelines;
    },
    wildcards,
  });
  rented.attach(queue);
  queue.events.on("models", () => {
    info = null;
  });
  // a render's end, a pod stopped, a cap: told where the user asked (notify.ts), never in the way of what it is about
  const notify = new Notify({ db, storage, registry, events: queue.events, stillFor: () => queue.stillFor(), batchCost: (from, to, notBefore) => rented.batchCost(from, to, notBefore) });
  notify.watch();
  // the reset codes and the sign-ins go to the data folder's log file as well as the console (none in the tests)
  const access = new Access(db, notify, { logFile: dirs.dataDir ? join(dirs.dataDir, "logs", "afflatus.log") : undefined });
  // each locked ComfyUI told which of its logins opened from Afflatus still hold: a device signed out loses its ComfyUI too
  const comfyLogins = followComfyLogins({ access, machines, down: (id) => rented.podDown(id) !== null });
  const timelines = new Timelines(db, storage, registry, queue.events);
  const precompute = dirs.precompute === false ? null : new Precompute(db, timelines.media, dirs.precompute);
  // a linked file that changed on the disk: what the timelines derived from it (strips, motion, scenes) goes too
  const linked = new Linked(db, storage, queue.events, timelines);
  // Undo and Redo put a linked folder's file they take out of the bin back into its directory, as the bin's Restore does
  timelines.history.backToFolder = (a) => linked.restore(a);
  await linked.load();
  // what changed in the linked directories while Afflatus was not running: read in the background
  void linked.scanAll();
  // unkept results to the bin after a day, the bin emptied after a week, drafts left empty thrown away: checked at start and every hour
  const runSweep = () =>
    readSettings(db).then((s) => sweep(db, storage, Date.now(), keepOf(s), dirs.dataDir ? join(dirs.dataDir, "backups") : null))
      // what went to the bin, or only out of it for good
      .then((r) => {
        if (r.binned || r.erased) queue.events.emit("library", { change: r.binned ? "binned" : "erased" } satisfies LibraryChange);
        // what is erased may take a timeline's old Undo steps with it: its Undo button says so
        if (r.erased) queue.events.emit("timeline");
      })
      .then(() => sweepIdleDrafts(db, registry))
      // the times of renders older than they are kept one by one become figures per model and day
      .then(async () => fold(db, (await readSettings(db)).renderHistoryDays))
      // the database's own tidying: old finished jobs nothing names deleted, old jobs' resumes cut down, the word index
      // merged, gone machines' notes dropped (tidy.ts); the Queue's history is told when jobs went
      .then(async () => {
        const s = await readSettings(db);
        if (await tidyDb(db, { jobDays: s.jobHistoryDays, renderDays: s.renderHistoryDays })) queue.events.emit("queue");
      })
      .catch((err) => console.warn("[sweep]", (err as Error).message));
  // what the items made before 0075_kept_bytes keep beside their file, counted in their sizes: read once, in the background
  void fillKeptBytes(db, storage).catch((err) => console.warn("[kept bytes]", (err as Error).message));
  const sweeper = setInterval(runSweep, 60 * 60_000);
  sweeper.unref();
  let firstSweep: NodeJS.Timeout | null = null;
  const swept = new Promise<unknown>((resolve) => {
    firstSweep = setTimeout(() => resolve(runSweep()), dirs.firstSweepMs ?? 0);
    firstSweep.unref();
  });
  const downloads = new Downloads(queue.events, dirs.dataDir ? join(dirs.dataDir, "downloads.json") : undefined);
  const shippedPresets = new ShippedPresets(dirs.shippedPresets === undefined ? shippedPresetsDir() : dirs.shippedPresets);
  const machineOf = async (id: string) => (await machines()).find((m) => m.machine.id === id);
  let podFilesTold: NodeJS.Timeout | null = null;
  const podFiles = new PodFiles({
    db, downloads,
    comfyOf: async (id) => (await machineOf(id))?.comfy ?? null,
    cloudOf: async (id) => (await machineOf(id))?.machine.rented?.cloud ?? null,
    // where a file comes from: the presets, and the Model sets' files and the deployed pods' lists too, whichever pod fetches
    // it: a set's file known only to that set's deploys failed on another pod ("no site is known"), though the queue had
    // judged it sendable there (card #150)
    lookup: { db, presets: () => knownFiles({ db, shippedPresets }), families: () => registry.families(), comfyDir: async () => (await readSettings(db)).comfyDir },
    settings: () => readSettings(db),
    // its pod up: a pod filling its volume takes no render, but gets its files
    alive: (id) => rented.podDown(id) === null,
    gone: (id) => rented.podGone(id),
    // its ComfyUI is not restarted under work from outside Afflatus either (its own page's): that would be lost with it
    busy: (id) => queue.busyOn(id),
    makesRoom: async (id) => Boolean((await machineOf(id))?.machine.rented?.makeRoom),
    onVolume: async (id) => Boolean((await machineOf(id))?.machine.rented?.volume),
    volumeBytes: (id) => rented.volumeBytes(id),
    packsTime: (id, from, to) => void keepPacksTime(db, id, from, to).catch((err) => console.warn("[pod packs]", (err as Error).message)),
    // a file there now or gone: the pod's folders and its node list (whose choices name the files) are read again; a file
    // that failed changes neither (49 failed files once gave 43 reads of the node list). Its jobs are looked at again
    settled: (id, files) => {
      if (!files) return queue.nudge();
      void machineOf(id).then((m) => {
        m?.comfy.forgetFiles();
        queue.nudge();
      });
    },
    // the pods' rows are in the queue's view (rentedOf): a file's progress is said as the queue is, every 2 s at most
    changed: () => {
      if (podFilesTold) return;
      podFilesTold = setTimeout(() => {
        podFilesTold = null;
        queue.events.emit("queue");
      }, 2000);
      podFilesTold.unref();
    },
  });
  // their progress said as the queue is, every 2 s at most (a pod's come through podFiles' own)
  let downloadsTold: NodeJS.Timeout | null = null;
  queue.events.on("downloads", () => {
    if (downloadsTold) return;
    downloadsTold = setTimeout(() => {
      downloadsTold = null;
      queue.events.emit("queue");
    }, 2000);
    downloadsTold.unref();
  });
  // what pods are getting is followed every second, while any is
  const podFilesTimer = setInterval(() => void podFiles.tick().catch((err) => console.warn("[pod files]", (err as Error).message)), 1000);
  podFilesTimer.unref();
  if (dirs.keepAwake) rented.awake = new KeepAwake();
  // RunPod read from now, once the pods' files Rented answers through are made
  rented.run();
  const services: Services = {
    db, dbKind, storage, linked, registry, comfy, machines, comfyOf, comfyFolder: () => comfyFolder(), queue, timelines, wildcards, rented, notify, access, mcp: { tokens: new McpTokens(db), where: new WhereNow(db) }, podFiles, podOutside, downloads,
    shippedPresets,
    officialSizes: new OfficialSizes(db, () => registry.families(), async () => (await readSettings(db)).civitaiLookups),
    updates: null as unknown as Updates,
    hashes: null as unknown as ModelHashes,
    faces: null,
    hunt: null as unknown as Hunt,
    started: swept.then(() => undefined),
    precompute,
    async close() {
      services.hunt.stop();
      clearInterval(sweeper);
      if (firstSweep) clearTimeout(firstSweep);
      clearInterval(podFilesTimer);
      services.faces?.stop();
      rented.stop();
      notify.stop();
      access.stop();
      comfyLogins.stop();
      await comfyLogins.settled();
      await precompute?.stop();
      // a hash pass under way (a checkpoint read in full takes a minute) ends before the database closes under it
      clearTimeout(firstHashes);
      clearInterval(checker);
      await services.hashes.stop();
      queue.stop();
      await queue.idle();
      await podOutside.settled();
      pool.forEach((c) => c.close());
      await db.destroy();
    },
  };
  services.updates = new Updates(services);
  // a hunt kept from before carries on; its notices go where the others do, its summary with the queue's status
  services.hunt = new Hunt(services);
  services.hunt.tell = (kind, notice) => notify.say(kind, notice);
  // a hunt an MCP token started deploys only within that token's cap and the app's, asked again when its GPU is found
  services.hunt.mayDeploy = (token, hour, gpu) => huntMayDeploy(services, token, hour, gpu);
  await services.hunt.run();
  // every model file hashed once, a minute after the start (and on "Hash now"), waiting while this computer renders
  services.hashes = new ModelHashes(services);
  // work queued in its ComfyUI from outside Afflatus holds the disk as a render of Afflatus's does
  services.hashes.runningOn = (id) => queue.busyOn(id);
  const firstHashes = setTimeout(() => void services.hashes.run(), 60_000);
  firstHashes.unref();
  // the kit's people's pictures read for their faces (the clearest is sent first), on a machine that renders nothing then
  services.faces = new FaceReader({ db, storage, machines, busyOn: (id) => queue.busyOn(id), podDown: (id) => rented.podDown(id), read: () => queue.events.emit("entities") });
  services.faces.start();
  // Settings › Model files: the uses of the renders from before 0.8.2 read once (backfillUses), and what Civitai says of
  // the versions the files were matched to (their names and pictures), a while after the start and every hour after
  const library = () => {
    void backfillUses(services).catch((err: Error) => console.warn("[model uses]", err.message));
    void fillCivitai(services).catch((err: Error) => console.warn("[model files]", err.message));
    // what Delete moved, as it is found now (put back by Explorer, emptied by Windows): written here, never on a read
    void settleAway(services).catch((err: Error) => console.warn("[model files]", err.message));
  };
  // a Delete cut short by a stop (its row written, its move not said done) settled before anything reads the list
  await settlePending(services).catch((err: Error) => console.warn("[model files]", err.message));
  const firstLibrary = setTimeout(library, 90_000);
  firstLibrary.unref();
  // the daily check for newer model versions rides on the hourly sweep: it only runs when the user asked for it. What
  // goes wrong is logged and kept on the report (daily), never thrown at a timer
  const daily = () => void services.updates.daily().catch((err) => console.warn("[updates]", (err as Error).message));
  // the hashing rides on it too: a file added or replaced since the last pass is hashed and matched within the hour, not
  // at the next start (a pass that finds nothing changed only lists the folders; it waits while this computer renders)
  const checker = setInterval(() => {
    daily();
    void services.hashes.run();
    library();
  }, 60 * 60_000);
  checker.unref();
  const firstCheck = setTimeout(daily, 30_000);
  firstCheck.unref();
  const closeBefore = services.close;
  services.close = async () => {
    clearInterval(checker);
    clearTimeout(firstCheck);
    clearTimeout(firstHashes);
    clearTimeout(firstLibrary);
    await closeBefore();
  };
  return services;
}

/**
 * Each step's live preview written to `dir/<prompt id>/step-<n>-sigma-<s>.<ext>`, while `dir` exists (made by hand for a
 * measuring series, removed after): the swap judge's material. Best effort, never in a render's way. @internal
 */
export function keepPreview(dir: string) {
  return (promptId: string, at: { step: number; steps: number; sigma: number | null }, bytes: Uint8Array, mime: string): void => {
    // the prompt's id is ComfyUI's word, made a folder's name: a uuid's letters only, never a way out of the folder (card #254)
    if (!existsSync(dir) || !/^[\w-]{1,64}$/.test(promptId)) return;
    const ext = mime === "video/mp4" ? "mp4" : mime === "image/webp" ? "webp" : mime === "image/png" ? "png" : "jpg";
    const name = `step-${String(at.step).padStart(2, "0")}-of-${at.steps}-sigma-${at.sigma === null ? "x" : at.sigma.toFixed(3)}.${ext}`;
    void mkdir(join(dir, promptId), { recursive: true }).then(() => writeFile(join(dir, promptId, name), bytes)).catch(() => {});
  };
}
