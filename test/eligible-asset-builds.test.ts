import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { appMediaType } from "../src/app.js";
import { assetBuildMediaType } from "../src/assets.js";
import { createArtifactMemory } from "../src/cloudflare.js";
import {
  AssetBuildUnavailableError,
  createEligibleAssetBuilds,
  serveEligibleAssetBuild,
} from "../src/cloudflare-assets.js";
import {
  adaptPromiseAppReleaseStore,
  adaptPromiseArtifactReader,
  createAppReleaseCore,
  createDeterministicMemoryAppReleaseStore,
} from "../src/effect.js";
import {
  parseAppId,
  parseArtifactRef,
  parseIdempotencyKey,
  parseReleaseId,
  parseSha256Digest,
  parseSourceRevision,
  type ArtifactReader,
} from "../src/index.js";

const encode = (text: string) => new TextEncoder().encode(text);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
const digest = (bytes: Uint8Array) =>
  parseSha256Digest(`sha256:${hash(bytes).toString("hex")}`);
const policy = {
  maxManifestBytes: 4096,
  maxObjects: 8,
  maxObjectBytes: 4096,
  maxTotalBytes: 8192,
};

/** A real catalog holding verified Releases, and the reads made of its objects. */
async function catalogOf(names: readonly string[]) {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const reads: string[] = [];
  const put = (ref: string, bytes: Uint8Array<ArrayBuffer>) => {
    objects.set(ref, bytes);
    return {
      artifactRef: ref,
      digest: digest(bytes),
      version: "v1",
      byteLength: bytes.byteLength,
    };
  };
  const store = createDeterministicMemoryAppReleaseStore();
  let eligibilityReads = 0;
  /** Runs before the catalog answers whether a Release may be used. */
  let beforeEligibility = () => Promise.resolve();
  const { readReleaseLifecycle } = store;
  if (readReleaseLifecycle === undefined)
    throw new Error("The memory store reads lifecycles");
  const catalog = createAppReleaseCore({
    store: adaptPromiseAppReleaseStore({
      ...store,
      readReleaseLifecycle: async (releaseId) => {
        eligibilityReads += 1;
        await beforeEligibility();
        return readReleaseLifecycle(releaseId);
      },
    }),
    artifactReader: adaptPromiseArtifactReader({
      read: ({ artifactRef }) => {
        const bytes = objects.get(artifactRef);
        if (bytes === undefined) return Promise.resolve({ kind: "missing" });
        return Promise.resolve({
          kind: "verified",
          digest: digest(bytes),
          mediaType: artifactRef.endsWith(".root")
            ? appMediaType
            : assetBuildMediaType,
          byteLength: bytes.byteLength,
          bytes: { byteLength: bytes.byteLength, copy: () => bytes.slice() },
        });
      },
    }),
  });
  const appId = parseAppId("app_desktop");
  await Effect.runPromise(catalog.createApp({ appId }));
  const lists = new Map<string, number>();
  for (const name of names) {
    const files = ["/index.html", "/shell.js", "/assets/part.js"].map(
      (path) => ({
        path,
        ...put(
          `artifact:${name}${path.replaceAll("/", ".")}`,
          encode(`${name} ${path}`),
        ),
        contentType: path.endsWith(".html") ? "text/html" : "text/javascript",
      }),
    );
    const list = put(
      `artifact:${name}.list`,
      encode(
        JSON.stringify({
          format: "fungi-assets-v1",
          base: "./",
          assets: files,
        }),
      ),
    );
    lists.set(name, list.byteLength);
    const root = put(
      `artifact:${name}.root`,
      encode(
        JSON.stringify({
          format: "fungi-app-v1",
          ui: { ...list, mediaType: assetBuildMediaType },
        }),
      ),
    );
    const releaseId = parseReleaseId(`rel_${name}`);
    await Effect.runPromise(
      catalog.createRelease({
        appId,
        releaseId,
        artifact: {
          artifactRef: parseArtifactRef(root.artifactRef),
          artifactDigest: root.digest,
          provenance: {
            sourceRevision: parseSourceRevision(`git:${"a".repeat(40)}`),
            sourceTreeDigest: root.digest,
            buildRecipeDigest: root.digest,
          },
        },
      }),
    );
    await Effect.runPromise(catalog.verifyReleaseArtifact(releaseId));
  }
  eligibilityReads = 0;
  const bucket = {
    head: () => Promise.resolve(null),
    get: (ref: string) => {
      reads.push(ref);
      const bytes = objects.get(ref);
      return Promise.resolve(
        bytes === undefined
          ? null
          : {
              version: "v1",
              size: bytes.byteLength,
              checksums: { sha256: Uint8Array.from(hash(bytes)).buffer },
              body: new Blob([bytes]).stream(),
            },
      );
    },
  };
  return {
    catalog,
    bucket,
    reads,
    objects,
    listBytes: (name: string) => lists.get(name) ?? 0,
    eligibilityReads: () => eligibilityReads,
    beforeEligibility: (run: () => Promise<void>) => {
      beforeEligibility = run;
    },
    ask: (
      builds: ReturnType<typeof createEligibleAssetBuilds>,
      name: string,
      limits = policy,
    ) =>
      builds({
        catalog,
        releaseId: parseReleaseId(`rel_${name}`),
        bucket,
        policy: limits,
      }),
    revoke: (name: string) =>
      Effect.runPromise(
        catalog.transition({
          kind: "revocation",
          releaseId: parseReleaseId(`rel_${name}`),
          idempotencyKey: parseIdempotencyKey(`idem_revoke_${name}`),
        }),
      ),
  };
}

describe("createEligibleAssetBuilds", () => {
  it("reads a Release's file list once and asks whether it may be used every time", async () => {
    const f = await catalogOf(["one"]);
    const builds = createEligibleAssetBuilds(4096);
    const first = await f.ask(builds, "one");
    expect(first?.build.assets.map(({ path }) => path)).toEqual([
      "/index.html",
      "/shell.js",
      "/assets/part.js",
    ]);
    // The list alone: never the App's root or backend. Eligibility is asked
    // before the list is read and again after.
    expect(f.reads).toEqual(["artifact:one.list"]);
    expect(f.eligibilityReads()).toBe(2);
    for (let request = 0; request < 5; request += 1)
      expect((await f.ask(builds, "one"))?.build).toBe(first?.build);
    expect(f.reads).toEqual(["artifact:one.list"]);
    expect(f.eligibilityReads()).toBe(7);
  });

  it("refuses a revoked Release at once with its list remembered", async () => {
    const f = await catalogOf(["one", "two"]);
    const builds = createEligibleAssetBuilds(4096);
    expect(await f.ask(builds, "one")).not.toBeNull();
    expect(await f.ask(builds, "two")).not.toBeNull();
    await f.revoke("one");
    expect(await f.ask(builds, "one")).toBeNull();
    expect(await f.ask(builds, "two")).not.toBeNull();
  });

  it("refuses a Release revoked while its list was being read", async () => {
    const f = await catalogOf(["one"]);
    const builds = createEligibleAssetBuilds(4096);
    let asked = 0;
    f.beforeEligibility(async () => {
      asked += 1;
      if (asked === 2) await f.revoke("one");
    });
    expect(await f.ask(builds, "one")).toBeNull();
    expect(f.reads).toEqual(["artifact:one.list"]);
  });

  it("refuses a Release the catalog does not hold", async () => {
    const f = await catalogOf(["one"]);
    expect(await f.ask(createEligibleAssetBuilds(4096), "none")).toBeNull();
    expect(f.reads).toEqual([]);
  });

  it("fails when the catalog cannot answer, with the list remembered or not", async () => {
    const f = await catalogOf(["one"]);
    const builds = createEligibleAssetBuilds(4096);
    const outage = () => Promise.reject(new Error("the catalog is down"));
    f.beforeEligibility(outage);
    await expect(f.ask(builds, "one")).rejects.toThrow();
    f.beforeEligibility(() => Promise.resolve());
    expect(await f.ask(builds, "one")).not.toBeNull();
    f.beforeEligibility(outage);
    await expect(f.ask(builds, "one")).rejects.toThrow();
  });

  it("never accepts a list whose bytes are not the ones verified", async () => {
    const f = await catalogOf(["one"]);
    const builds = createEligibleAssetBuilds(4096);
    const real = f.objects.get("artifact:one.list");
    if (real === undefined) throw new Error("The list was stored");
    const changed = real.slice();
    changed[changed.length - 3] = 0x20;
    f.objects.set("artifact:one.list", changed);
    await expect(f.ask(builds, "one")).rejects.toThrow(
      AssetBuildUnavailableError,
    );
    f.objects.delete("artifact:one.list");
    await expect(f.ask(builds, "one")).rejects.toThrow(
      AssetBuildUnavailableError,
    );
    // Neither failure was remembered.
    f.objects.set("artifact:one.list", real);
    expect(await f.ask(builds, "one")).not.toBeNull();
  });

  it("holds a bounded size and lets the least recently used list go", async () => {
    const f = await catalogOf(["one", "two", "six"]);
    const builds = createEligibleAssetBuilds(f.listBytes("one") * 2);
    for (const name of ["one", "two", "one", "six", "one", "two"])
      expect(await f.ask(builds, name)).not.toBeNull();
    expect(f.reads).toEqual([
      "artifact:one.list",
      "artifact:two.list",
      "artifact:six.list",
      // "two" left for "six"; "one" was used since and stayed.
      "artifact:two.list",
    ]);
    // A list larger than the whole bound is served and never held.
    const small = createEligibleAssetBuilds(1);
    f.reads.length = 0;
    await f.ask(small, "one");
    await f.ask(small, "one");
    expect(f.reads).toHaveLength(2);
  });

  it("applies the policy it is given, whatever it remembers", async () => {
    const f = await catalogOf(["one"]);
    const builds = createEligibleAssetBuilds(4096);
    expect(await f.ask(builds, "one")).not.toBeNull();
    await expect(
      f.ask(builds, "one", { ...policy, maxObjects: 1 }),
    ).rejects.toThrow("Asset count exceeds policy");
  });

  it("serves a file with one read of it, and refuses a changed one", async () => {
    const f = await catalogOf(["one"]);
    const eligible = await f.ask(createEligibleAssetBuilds(4096), "one");
    if (eligible === null) throw new Error("The Release is eligible");
    f.reads.length = 0;
    const serve = (path: string) =>
      serveEligibleAssetBuild({
        build: eligible.build,
        base: "/mount/",
        bucket: f.bucket,
        request: new Request(`https://hub.example/mount${path}`),
      });
    expect(await (await serve("/shell.js")).text()).toBe("one /shell.js");
    expect(f.reads).toEqual(["artifact:one.shell.js"]);
    f.objects.set("artifact:one.shell.js", encode("two /shell.js"));
    await expect(serve("/shell.js")).rejects.toThrow(
      AssetBuildUnavailableError,
    );
  });
});

describe("createArtifactMemory", () => {
  const file = (name: string) => {
    const bytes = encode(`${name}: ten bytes`);
    return {
      bytes,
      input: {
        artifactRef: parseArtifactRef(`artifact:${name}`),
        expectedDigest: digest(bytes),
      },
    };
  };
  /** A store that counts its reads and may change or lose a file. */
  const storeOf = (...names: string[]) => {
    const stored = new Map<string, Uint8Array>(
      names.map((name) => [`artifact:${name}`, file(name).bytes]),
    );
    const reads: string[] = [];
    const reader: ArtifactReader = {
      read: ({ artifactRef, expectedDigest }) => {
        reads.push(artifactRef);
        const bytes = stored.get(artifactRef);
        if (bytes === undefined) return Promise.resolve({ kind: "missing" });
        const actualDigest = digest(bytes);
        if (actualDigest !== expectedDigest)
          return Promise.resolve({ kind: "digest-mismatch", actualDigest });
        return Promise.resolve({
          kind: "verified",
          digest: actualDigest,
          mediaType: appMediaType,
          byteLength: bytes.byteLength,
          bytes: { byteLength: bytes.byteLength, copy: () => bytes.slice() },
        });
      },
    };
    return { stored, reads, reader };
  };

  it("reads a verified file once for every reader it is given to", async () => {
    const store = storeOf("one");
    const memory = createArtifactMemory(1024);
    const { bytes, input } = file("one");
    for (let read = 0; read < 3; read += 1) {
      const result = await memory(store.reader).read(input);
      if (result.kind !== "verified") throw new Error("The file is stored");
      expect(result.bytes.copy()).toEqual(bytes);
      // What one caller does to its copy never reaches the next one.
      result.bytes.copy().fill(0);
    }
    expect(store.reads).toEqual(["artifact:one"]);
  });

  it("reads the store for every publication check", async () => {
    const store = storeOf("one");
    const reader = createArtifactMemory(1024)(store.reader);
    const { input } = file("one");
    await reader.read(input);
    store.stored.delete("artifact:one");
    expect(
      await reader.read({ ...input, verification: "publication" }),
    ).toEqual({ kind: "missing" });
  });

  it("remembers no missing, changed or differently pinned file", async () => {
    const store = storeOf();
    const reader = createArtifactMemory(1024)(store.reader);
    const { bytes, input } = file("one");
    expect(await reader.read(input)).toEqual({ kind: "missing" });
    store.stored.set("artifact:one", encode("something else"));
    expect(await reader.read(input)).toMatchObject({ kind: "digest-mismatch" });
    store.stored.set("artifact:one", bytes);
    expect(await reader.read(input)).toMatchObject({ kind: "verified" });
    const pinned = { version: "v2", byteLength: bytes.byteLength };
    await reader.read({ ...input, expectedObject: pinned });
    expect(store.reads).toHaveLength(4);
  });

  it("holds a bounded size and lets the least recently used file go", async () => {
    const store = storeOf("one", "two", "six");
    const reader = createArtifactMemory(file("one").bytes.byteLength * 2)(
      store.reader,
    );
    for (const name of ["one", "two", "one", "six", "one", "two"])
      await reader.read(file(name).input);
    expect(store.reads).toEqual([
      "artifact:one",
      "artifact:two",
      "artifact:six",
      "artifact:two",
    ]);
  });
});
