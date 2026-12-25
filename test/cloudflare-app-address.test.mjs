import { expect, it } from "vitest";
import { publicAssetBase } from "../src/assets.ts";
import { readPublicAppAddress } from "../src/cloudflare-assets.ts";
import { parseReleaseId, parseStableRoute } from "../src/index.ts";

const origin = "https://apps.example";
const stableRoute = parseStableRoute("/shop");
const folder = (version) =>
  publicAssetBase(stableRoute, parseReleaseId(`rel_${version}`));

const markup = `export default '<img src="icon.svg">';`;

/** The address while it shows one version of an App with a page and files. */
async function showing(version, base = "./", head = "") {
  const page = `<!doctype html>${head}
<link rel="stylesheet" href="./assets/${version}.css">
<link rel="icon" href="icon.svg?v=2">
<script type="module" src="./assets/${version}.js"></script>
<script type="module" src="./my file.js"></script>
<script type="module" src="./café.js"></script>
<a href="#part">Part</a><a href="./orders/7">Order</a>
<a href="https://elsewhere.example/icon.svg">Elsewhere</a>`;
  const objects = new Map();
  const assets = [];
  for (const [path, contentType, text] of [
    ["/index.html", "text/html; charset=utf-8", page],
    [`/assets/${version}.js`, "text/javascript; charset=utf-8", version],
    [`/assets/${version}.css`, "text/css; charset=utf-8", "body {}"],
    ["/icon.svg", "image/svg+xml", "<svg/>"],
    ["/my file.js", "text/javascript; charset=utf-8", markup],
    ["/café.js", "text/javascript; charset=utf-8", markup],
  ]) {
    const body = new TextEncoder().encode(text);
    const sha256 = await globalThis.crypto.subtle.digest("SHA-256", body);
    const digest = [...new Uint8Array(sha256)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const artifactRef = `artifact:${version}-${assets.length}`;
    objects.set(artifactRef, {
      version: "v1",
      size: body.byteLength,
      checksums: { sha256 },
      text,
    });
    assets.push({
      path,
      contentType,
      artifactRef,
      digest: `sha256:${digest}`,
      version: "v1",
      byteLength: body.byteLength,
    });
  }
  const list = new TextEncoder().encode(
    JSON.stringify({ format: "fungi-assets-v1", base, assets }),
  );
  return (path, init = {}) =>
    readPublicAppAddress({
      stableRoute,
      selected: {
        releaseId: parseReleaseId(`rel_${version}`),
        bytes: { byteLength: list.byteLength, copy: () => list.slice() },
      },
      bucket: {
        head: async (key) => objects.get(key) ?? null,
        get: async (key) => {
          const object = objects.get(key);
          return object === undefined
            ? null
            : { ...object, body: new globalThis.Response(object.text).body };
        },
      },
      policy: {
        maxManifestBytes: 10_000,
        maxObjects: 12,
        maxObjectBytes: 10_000,
        maxTotalBytes: 40_000,
      },
      request: new globalThis.Request(origin + path, {
        ...init,
        headers: init.headers ?? { accept: "text/html" },
        redirect: "manual",
      }),
    });
}

it.each(["/shop/", "/shop/?from=mail", "/shop/orders/7", "/shop/a/b/c?x=1"])(
  "the page opened at %s names the files of its own version",
  async (path) => {
    const response = await (await showing("one"))(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("etag")).toBeNull();
    const html = await response.text();
    expect(html).toContain(`href="${folder("one")}assets/one.css"`);
    expect(html).toContain(`href="${folder("one")}icon.svg?v=2"`);
    expect(html).toContain(`src="${folder("one")}assets/one.js"`);
    expect(html).toContain(`src="${folder("one")}my%20file.js"`);
    expect(html).toContain(`src="${folder("one")}caf%C3%A9.js"`);
    // Links to a part of the page, another page and elsewhere stay as written.
    expect(html).toContain('href="#part"');
    expect(html).toContain('href="./orders/7"');
    expect(html).toContain('href="https://elsewhere.example/icon.svg"');
  },
);

it("the address without its slash keeps the query", async () => {
  const response = await (await showing("one"))("/shop?from=mail");
  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe("/shop/?from=mail");
  expect(response.headers.get("cache-control")).toBe("no-store");
});

it("a file asked for at the address is found in the version it shows", async () => {
  const response = await (await showing("two"))("/shop/icon.svg?v=2");
  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe(`${folder("two")}icon.svg?v=2`);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const older = await (
    await showing("two")
  )("/shop/assets/one.js", {
    headers: { accept: "*/*" },
  });
  expect(older.status).toBe(404);
  expect(older.headers.get("cache-control")).toBe("no-store");
});

it.each(["my%20file.js", "caf%C3%A9.js"])(
  "%s is found by its name, not taken for a page",
  async (name) => {
    const response = await (await showing("two"))(`/shop/${name}`);
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(folder("two") + name);
  },
);

it("an address that is no valid name finds no file", async () => {
  const response = await (
    await showing("two")
  )("/shop/%E0%A4%A.js", {
    headers: { accept: "*/*" },
  });
  expect(response.status).toBe(404);
});

it("an App built for its version's folder opens the same way", async () => {
  const open = await showing("one", folder("one"));
  expect((await open("/shop/")).status).toBe(200);
  const elsewhere = await showing("one", "/elsewhere/");
  await expect(elsewhere("/shop/")).rejects.toThrow("Asset build unavailable");
});

// The page's policy (`base-uri 'none'`) makes a browser ignore a <base>.
it("a page's own <base> does not change where its files are", async () => {
  const base = '<base href="/elsewhere/">';
  const open = await showing("one", "./", base);
  const html = await (await open("/shop/orders/7")).text();
  expect(html).toContain(base);
  expect(html).toContain(`src="${folder("one")}assets/one.js"`);
});

it("a check without a body answers without one", async () => {
  const response = await (await showing("one"))("/shop/", { method: "HEAD" });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("");
});
