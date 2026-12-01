import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  decodeAssetBuild,
  assetBaseSchema,
  publicAssetBase,
  assetBuildMediaType,
} from "../src/assets.js";
import { readPublicAssetBuild } from "../src/cloudflare-assets.js";
import {
  parseStableRoute,
  parseReleaseId,
  parseSha256Digest,
} from "../src/index.js";
import * as Schema from "effect/Schema";

const policy = {
  maxManifestBytes: 4096,
  maxObjects: 3,
  maxObjectBytes: 100,
  maxTotalBytes: 150,
};
const index = {
  path: "/index.html",
  artifactRef: "artifact:index",
  digest: `sha256:${"a".repeat(64)}`,
  version: "native-r2-version",
  byteLength: 90,
  contentType: "text/html",
};
const encode = (assets: readonly object[]) =>
  new TextEncoder().encode(
    JSON.stringify({ format: "fungi-assets-v1", base: "/", assets }),
  );

describe("immutable asset root", () => {
  it("accepts only canonical same-origin Vite bases", () => {
    const decode = Schema.decodeUnknownSync(assetBaseSchema);
    expect(decode("/surfaces/inkcap/releases/rel_inkcap/")).toBe(
      "/surfaces/inkcap/releases/rel_inkcap/",
    );
    for (const base of [
      "https://elsewhere.example/",
      "//elsewhere.example/",
      "/a/../",
      "/base?query/",
      "/base#fragment/",
      "relative/",
      "/no-slash",
    ])
      expect(() => decode(base)).toThrow();
  });
  it("accepts the producer's index and split file while keeping independent limits", () => {
    const bytes = encode([
      index,
      {
        ...index,
        path: "/assets/app.js",
        byteLength: 50,
        contentType: "text/javascript",
      },
    ]);
    expect(decodeAssetBuild(bytes, policy).assets).toHaveLength(2);
    expect(() =>
      decodeAssetBuild(bytes, { ...policy, maxTotalBytes: 139 }),
    ).toThrow("bytes exceed");
    expect(() =>
      decodeAssetBuild(bytes, { ...policy, maxObjectBytes: 89 }),
    ).toThrow("bytes exceed");
    expect(() => decodeAssetBuild(bytes, { ...policy, maxObjects: 1 })).toThrow(
      "count exceeds",
    );
    expect(() =>
      decodeAssetBuild(bytes, {
        ...policy,
        maxManifestBytes: bytes.byteLength - 1,
      }),
    ).toThrow("manifest exceeds");
  });
  it("rejects duplicate paths, absent index, traversal and extra representation keys", () => {
    expect(() => decodeAssetBuild(encode([index, index]), policy)).toThrow(
      "Duplicate",
    );
    expect(() =>
      decodeAssetBuild(encode([{ ...index, path: "/app.js" }]), policy),
    ).toThrow("requires HTML index");
    expect(() =>
      decodeAssetBuild(encode([{ ...index, path: "/../index.html" }]), policy),
    ).toThrow();
    expect(() =>
      decodeAssetBuild(
        encode([{ ...index, mutablePrefix: "promoted" }]),
        policy,
      ),
    ).toThrow();
  });
});

it("keeps native asset redirects, queries and deep navigation inside the one resolved Surface build", async () => {
  const stableRoute = parseStableRoute("/inkcap");
  const releaseId = parseReleaseId("rel_inkcap");
  const base = publicAssetBase(stableRoute, releaseId);
  const body = new TextEncoder().encode(
    "<!doctype html><title>Selected</title>",
  );
  const hash = createHash("sha256").update(body).digest();
  const digest = parseSha256Digest(`sha256:${hash.toString("hex")}`);
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      format: "fungi-assets-v1",
      base,
      assets: [{ ...index, byteLength: body.byteLength, digest }],
    }),
  );
  let resolutions = 0;
  let resolvedReleaseId = releaseId;
  let gets = 0;
  const reader = {
    stableRoute,
    expectedReleaseId: releaseId,
    policy,
    catalog: {
      resolvePublicAssetBuildVersion: (
        _route: typeof stableRoute,
        expectedReleaseId: typeof releaseId,
      ) => {
        resolutions += 1;
        resolvedReleaseId = expectedReleaseId;
        return Promise.resolve({
          releaseId,
          mediaType: assetBuildMediaType,
          byteLength: bytes.byteLength,
          digest: parseSha256Digest(
            `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          ),
          bytes: { byteLength: bytes.byteLength, copy: () => bytes.slice() },
        });
      },
    },
    bucket: {
      head: () => Promise.resolve(null),
      get: () => {
        gets += 1;
        return Promise.resolve({
          version: index.version,
          size: body.byteLength,
          checksums: { sha256: Uint8Array.from(hash).buffer },
          body: new Blob([body]).stream(),
        });
      },
    },
  };
  const request = (path: string, accept = "text/html") =>
    new Request(`https://apps.example${path}`, { headers: { accept } });
  const redirect = await readPublicAssetBuild({
    ...reader,
    request: request(`${base}index.html?view=editor`),
  });
  expect(redirect.status).toBe(307);
  expect(redirect.headers.get("location")).toBe(`${base}?view=editor`);
  expect(resolutions).toBe(1);
  expect(resolvedReleaseId).toBe(releaseId);
  expect(gets).toBe(0);
  const trailing = await readPublicAssetBuild({
    ...reader,
    request: request(`${base.slice(0, -1)}?view=editor`),
  });
  expect(trailing.headers.get("location")).toBe(`${base}?view=editor`);
  const navigation = await readPublicAssetBuild({
    ...reader,
    request: request(`${base}editor/files/example.txt`),
  });
  expect(await navigation.text()).toBe(new TextDecoder().decode(body));
  expect(
    (
      await readPublicAssetBuild({
        ...reader,
        request: request(`${base}missing.js`, "*/*"),
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await readPublicAssetBuild({
        ...reader,
        request: request("/assets/index.js", "*/*"),
      })
    ).status,
  ).toBe(404);
});

function publicChunkReader() {
  const stableRoute = parseStableRoute("/grove");
  const releaseId = parseReleaseId("rel_cacheproof");
  const base = publicAssetBase(stableRoute, releaseId);
  const files = [
    [
      "/index.html",
      "text/html; charset=utf-8",
      "<!doctype html><title>App</title>",
    ],
    [
      "/assets/index-BAaK81E7.js",
      "text/javascript; charset=utf-8",
      "export const app = true;",
    ],
    [
      "/assets/index-Zs1pQ7.css",
      "text/css; charset=utf-8",
      "body { color: red; }",
    ],
    ["/assets/module-Qv12Ab.wasm", "application/wasm", "module"],
    ["/assets/bootstrap.abcdef12.json", "application/json", "{}"],
    [
      "/assets/document.abcdef12.html",
      "text/html",
      "<!doctype html><title>Entry</title>",
    ],
    [
      "/assets/bootstrap.abcdef12.webmanifest",
      "application/manifest+json",
      "{}",
    ],
    [
      "/assets/document.abcdef12.js",
      "text/html",
      "<!doctype html><title>HTML</title>",
    ],
    [
      "/assets/document.abcdef12.xhtml",
      "application/xhtml+xml",
      '<html xmlns="http://www.w3.org/1999/xhtml" />',
    ],
    ["/shell.js", "text/javascript", "export const shell = true;"],
  ] as const;
  const assets = files.map(([path, contentType, source], number) => {
    const body = new TextEncoder().encode(source);
    const hash = createHash("sha256").update(body).digest();
    return {
      path,
      contentType,
      body,
      hash,
      artifactRef: `artifact:cache-${String(number)}`,
      version: "v1",
      digest: parseSha256Digest(`sha256:${hash.toString("hex")}`),
      byteLength: body.byteLength,
    };
  });
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      format: "fungi-assets-v1",
      base: "./",
      assets: assets.map((asset) => ({
        path: asset.path,
        contentType: asset.contentType,
        artifactRef: asset.artifactRef,
        version: asset.version,
        digest: asset.digest,
        byteLength: asset.byteLength,
      })),
    }),
  );
  let eligible = true;
  let available = true;
  let resolutions = 0;
  const reader = {
    stableRoute,
    expectedReleaseId: releaseId,
    policy: {
      maxManifestBytes: 8192,
      maxObjects: 10,
      maxObjectBytes: 4096,
      maxTotalBytes: 16384,
    },
    catalog: {
      resolvePublicAssetBuildVersion: () => {
        resolutions += 1;
        if (!eligible) return Promise.reject(new Error("Release refused"));
        return Promise.resolve({
          releaseId,
          mediaType: assetBuildMediaType,
          byteLength: bytes.byteLength,
          digest: parseSha256Digest(
            `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          ),
          bytes: { byteLength: bytes.byteLength, copy: () => bytes.slice() },
        });
      },
    },
    bucket: {
      head: () => Promise.resolve(null),
      get: (ref: string) => {
        const asset = assets.find((item) => item.artifactRef === ref);
        return Promise.resolve(
          !available || !asset
            ? null
            : {
                version: asset.version,
                size: asset.byteLength,
                checksums: { sha256: Uint8Array.from(asset.hash).buffer },
                body: new Blob([asset.body]).stream(),
              },
        );
      },
    },
  };
  return {
    base,
    request: (path: string, init?: RequestInit) =>
      readPublicAssetBuild({
        ...reader,
        request: new Request(`https://apps.example${base}${path}`, init),
      }),
    revoke: () => {
      eligible = false;
    },
    removeObject: () => {
      available = false;
    },
    resolutions: () => resolutions,
  };
}

it.each(["index-BAaK81E7.js", "index-Zs1pQ7.css", "module-Qv12Ab.wasm"])(
  "caches verified public chunk %s by Release identity for GET, HEAD and admitted 304",
  async (file) => {
    const reader = publicChunkReader();
    const get = await reader.request(`assets/${file}`);
    const cache = "public, max-age=31536000, immutable";
    expect(get.status).toBe(200);
    expect(get.headers.get("Cache-Control")).toBe(cache);
    expect(await get.text()).not.toBe("");
    const head = await reader.request(`assets/${file}`, { method: "HEAD" });
    expect(head.headers.get("Cache-Control")).toBe(cache);
    expect(await head.text()).toBe("");
    const etag = get.headers.get("ETag");
    expect(etag).not.toBeNull();
    const cached = await reader.request(`assets/${file}`, {
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("Cache-Control")).toBe(cache);
    expect(reader.resolutions()).toBe(3);
    reader.revoke();
    await expect(
      reader.request(`assets/${file}`, {
        headers: { "If-None-Match": etag ?? "" },
      }),
    ).rejects.toThrow("Release refused");
    expect(reader.resolutions()).toBe(4);
  },
);

it.each([
  "",
  "editor/file",
  "assets/missing.abcdef12.js",
  "assets/document.abcdef12",
  "assets/bootstrap.abcdef12.json",
  "assets/bootstrap.abcdef12.webmanifest",
  "assets/document.abcdef12.js",
  "assets/document.abcdef12.xhtml",
])(
  "keeps entry/bootstrap and asset-looking HTML fallback %s no-store, including 304",
  async (path) => {
    const reader = publicChunkReader();
    const get = await reader.request(path, {
      headers: { Accept: "text/html" },
    });
    expect(get.status).toBe(200);
    expect(get.headers.get("Cache-Control")).toBe("no-store");
    const cached = await reader.request(path, {
      headers: {
        Accept: "text/html",
        "If-None-Match": get.headers.get("ETag") ?? "",
      },
    });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("Cache-Control")).toBe("no-store");
    expect(reader.resolutions()).toBe(2);
  },
);

it("does not extend the chunk policy to redirects, errors, other paths or unavailable objects", async () => {
  const reader = publicChunkReader();
  for (const [path, status] of [
    ["index.html", 307],
    ["assets/missing.js", 404],
  ] as const) {
    const response = await reader.request(path);
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBeNull();
  }
  const rootCode = await reader.request("shell.js");
  expect(rootCode.headers.get("Cache-Control")).toBe(
    "public, max-age=0, must-revalidate",
  );
  const outside = await reader.request("../../../../assets/index-BAaK81E7.js");
  expect(outside.status).toBe(404);
  expect(outside.headers.get("Cache-Control")).toBeNull();
  const wrongMethod = await reader.request("assets/index-BAaK81E7.js", {
    method: "POST",
  });
  expect(wrongMethod.status).toBe(404);
  expect(wrongMethod.headers.get("Cache-Control")).toBeNull();
  reader.removeObject();
  await expect(reader.request("assets/index-BAaK81E7.js")).rejects.toThrow(
    "Asset build unavailable",
  );
});
