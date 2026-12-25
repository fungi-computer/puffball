import {
  handleAssetRequest,
  type AssetManifest,
} from "@fungi.computer/cloudflare-worker-bundler/assets";
import * as Effect from "effect/Effect";
import type { AppReleaseCore } from "./effect.js";
import type {
  AppReleaseCatalog,
  Release,
  ReleaseId,
  ResolvedApp,
  StableRoute,
} from "./index.js";
import {
  AppReleaseReleaseAbsentError,
  AppReleaseTransitionReleaseRevokedError,
  AppReleaseTransitionReleaseUnverifiedError,
  type ImmutableArtifactBytes,
  type VerifiedAppArtifactReference,
} from "./internal/app-release-contract.js";
import {
  assetBuildMediaType,
  decodeAssetBuild,
  publicAssetBase,
  type AssetBuild,
  type AssetBuildPolicy,
  type BuildAsset,
} from "./assets.js";
import { createByteMemory } from "./internal/byte-memory.js";

/** Native R2 metadata: checksums are validated by R2, not custom metadata claims. */
export type AssetR2Object = {
  readonly version: string;
  readonly size: number;
  readonly checksums: { readonly sha256?: ArrayBuffer };
};
/** Native R2 operations required to verify and serve one asset build. */
export type AssetR2Bucket = {
  /** Read immutable object metadata without loading its body. */
  head(key: string): Promise<AssetR2Object | null>;
  /** Read immutable object metadata and its streaming body. */
  get(
    key: string,
  ): Promise<
    (AssetR2Object & { readonly body: ReadableStream<Uint8Array> }) | null
  >;
};

type HtmlElement = Readonly<{
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}>;
/** The part of the runtime's own HTML parser used here. */
declare const HTMLRewriter: new () => {
  on(
    selector: string,
    handlers: Readonly<{ element: (element: HtmlElement) => void }>,
  ): void;
  transform(response: Response): Response;
};

/** A missing referenced object is an unavailable build, never an unknown-path 404. */
export class AssetBuildUnavailableError extends Error {
  constructor() {
    super("Asset build unavailable");
    this.name = "AssetBuildUnavailableError";
  }
}

export function matchesAssetObject(
  asset: BuildAsset,
  object: AssetR2Object | null,
): boolean {
  if (
    !object?.checksums.sha256 ||
    object.version !== asset.version ||
    object.size !== asset.byteLength
  )
    return false;
  return sha256Digest(object.checksums.sha256) === asset.digest;
}

function sha256Digest(hash: ArrayBuffer): string {
  const hex = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `sha256:${hex}`;
}

/** How many stored files are looked at side by side; each look is a trip to the store. */
const objectChecksAtOnce = 16;

/**
 * Look at every stored object of a build, side by side and in order. The first
 * refusal is the answer, and no further object is looked at after it.
 */
export function checkStoredObjects<Item, Checked>(
  items: readonly Item[],
  check: (item: Item) => Promise<Checked>,
): Promise<Checked[]> {
  return Effect.runPromise(
    Effect.forEach(
      items,
      (item) =>
        // A look under way ends before the refusal is given, so nothing still
        // reaches for the store after the caller has its answer.
        Effect.uninterruptible(
          Effect.tryPromise({
            try: () => check(item),
            catch: (cause) => cause,
          }),
        ),
      { concurrency: objectChecksAtOnce },
    ),
  );
}

/** Verify every reference with bounded native metadata reads. */
export async function verifyAssetBuildObjects(
  bytes: Uint8Array,
  bucket: Pick<AssetR2Bucket, "head">,
  policy: AssetBuildPolicy,
): Promise<void> {
  const build = decodeAssetBuild(bytes, policy);
  await checkStoredObjects(build.assets, async (asset) => {
    if (!matchesAssetObject(asset, await bucket.head(asset.artifactRef)))
      throw new AssetBuildUnavailableError();
  });
}

/**
 * Caller supplies its owner-selected Release on every request. Catalog resolves
 * and rechecks eligibility; neither pathname nor child ASSETS selects authority.
 */
export async function readSelectedAssetBuild(options: {
  /** App snapshot resolved by the caller at this delivery boundary. */
  app: ResolvedApp;
  /** Trusted host mount pathname; a handle-root shell supplies "/". */
  base: string;
  bucket: AssetR2Bucket;
  policy: AssetBuildPolicy;
  request: Request;
  /** A Site answers a wrong address itself; an App always opens its one page. */
  site?: boolean;
}): Promise<Response> {
  if (options.app.ui?.mediaType !== assetBuildMediaType)
    throw new AssetBuildUnavailableError();
  return serveAssetBuild(
    decodeAssetBuild(options.app.ui.bytes.copy(), options.policy),
    { ...options, expectedBase: options.base, allowRelativeMount: true },
  );
}

/** An eligible Release and the list of files its UI is made of. */
export type EligibleAssetBuild = Readonly<{
  release: Release;
  build: AssetBuild;
}>;

/** Answers which files an eligible Release may serve; see {@link createEligibleAssetBuilds}. */
export type EligibleAssetBuilds = (
  options: Readonly<{
    catalog: Pick<AppReleaseCore, "resolveEligibleAppMetadata">;
    releaseId: ReleaseId;
    bucket: Pick<AssetR2Bucket, "get">;
    policy: AssetBuildPolicy;
  }>,
) => Promise<EligibleAssetBuild | null>;

/**
 * Which files an eligible Release may serve, for a page that loads many of
 * them one request at a time.
 *
 * Whether the Release may be used is read from the catalog on every call and
 * never remembered: a revoked, unverified or absent Release is null at once,
 * and a catalog that cannot answer is a failure, never a refusal.
 * Only the list of files is remembered, under its own SHA-256, so a list can
 * never go stale. `rememberedBytes` bounds the encoded lists held; the least
 * recently used leave first and are simply read and verified again.
 *
 * Calls that arrive together each read the list: a Worker request may not
 * wait for another request's read.
 */
export function createEligibleAssetBuilds(
  rememberedBytes: number,
): EligibleAssetBuilds {
  const lists = createByteMemory<AssetBuild>(rememberedBytes);
  return async ({ catalog, releaseId, bucket, policy }) => {
    const eligible = () =>
      Effect.runPromise(
        catalog.resolveEligibleAppMetadata(releaseId).pipe(
          Effect.map(({ release, description }) => ({
            release,
            ui: description.ui,
          })),
          Effect.catchIf(refusesRelease, () => Effect.succeed(null)),
        ),
      );
    const app = await eligible();
    if (app?.ui?.mediaType !== assetBuildMediaType) return null;
    const { release, ui } = app;
    // A list was accepted under one policy; another policy decides afresh.
    const key = JSON.stringify([
      ui.digest,
      policy.maxManifestBytes,
      policy.maxObjects,
      policy.maxObjectBytes,
      policy.maxTotalBytes,
    ]);
    const known = lists.recall(key);
    if (known !== undefined) return { release, build: known };
    const build = await readAssetBuild(ui, bucket, policy);
    lists.remember(key, build, ui.byteLength);
    // The read took time in which the Release may have been revoked.
    return (await eligible()) === null ? null : { release, build };
  };
}

/** The catalog answered, and the answer is that this Release may not be used. */
function refusesRelease(cause: unknown): boolean {
  return (
    cause instanceof AppReleaseReleaseAbsentError ||
    cause instanceof AppReleaseTransitionReleaseUnverifiedError ||
    cause instanceof AppReleaseTransitionReleaseRevokedError
  );
}

/** Read one file list by its verified reference and check its bytes. */
async function readAssetBuild(
  reference: VerifiedAppArtifactReference,
  bucket: Pick<AssetR2Bucket, "get">,
  policy: AssetBuildPolicy,
): Promise<AssetBuild> {
  const object = await bucket.get(reference.artifactRef);
  if (object === null) throw new AssetBuildUnavailableError();
  if (
    object.version !== reference.version ||
    object.size !== reference.byteLength ||
    object.size > policy.maxManifestBytes
  ) {
    await object.body.cancel();
    throw new AssetBuildUnavailableError();
  }
  const bytes = await new Response(object.body).arrayBuffer();
  if (
    sha256Digest(await crypto.subtle.digest("SHA-256", bytes)) !==
    reference.digest
  )
    throw new AssetBuildUnavailableError();
  return decodeAssetBuild(new Uint8Array(bytes), policy);
}

/** Serve one file of a build that {@link createEligibleAssetBuilds} resolved for this request. */
export function serveEligibleAssetBuild(options: {
  build: AssetBuild;
  /** Trusted host mount pathname, ending in `/`. */
  base: string;
  bucket: AssetR2Bucket;
  request: Request;
}): Promise<Response> {
  return serveAssetBuild(options.build, {
    ...options,
    expectedBase: options.base,
    allowRelativeMount: true,
  });
}

/** Anonymous Surface delivery uses its current selection, never arbitrary unpublished IDs. */
export async function readPublicAssetBuild(options: {
  catalog: Pick<AppReleaseCatalog, "resolvePublicAssetBuildVersion">;
  stableRoute: StableRoute;
  expectedReleaseId: ReleaseId;
  bucket: AssetR2Bucket;
  policy: AssetBuildPolicy;
  request: Request;
}): Promise<Response> {
  const snapshot = await options.catalog.resolvePublicAssetBuildVersion(
    options.stableRoute,
    options.expectedReleaseId,
  );
  const build = decodeAssetBuild(snapshot.bytes.copy(), options.policy);
  return serveAssetBuild(build, {
    ...options,
    expectedBase: publicAssetBase(
      options.stableRoute,
      options.expectedReleaseId,
    ),
    allowRelativeMount: true,
    cachePublicChunks: true,
  });
}

/**
 * Serve an App at its own address. The page is answered there and its files in
 * their version's folder, so an open page never mixes two versions. Nothing
 * the address itself answers is kept by a cache.
 */
export async function readPublicAppAddress(options: {
  stableRoute: StableRoute;
  /** The version the address shows now, with its verified file list. */
  selected: Readonly<{ releaseId: ReleaseId; bytes: ImmutableArtifactBytes }>;
  bucket: AssetR2Bucket;
  policy: AssetBuildPolicy;
  request: Request;
}): Promise<Response> {
  const { stableRoute, selected, request } = options;
  const build = decodeAssetBuild(selected.bytes.copy(), options.policy);
  const versionBase = publicAssetBase(stableRoute, selected.releaseId);
  if (build.base !== "./" && build.base !== versionBase)
    throw new AssetBuildUnavailableError();
  const base = `${stableRoute}/`;
  const files = new Set(
    build.assets.flatMap(({ path, contentType }) =>
      contentType.startsWith("text/html") ? [] : [path.slice(1)],
    ),
  );
  /** Where a file of this version is; null for a page or another address. */
  const versionFile = (address: string): string | null => {
    const root = new URL(base, request.url);
    const target = new URL(address, root);
    if (!target.href.startsWith(root.href)) return null;
    const path = fileName(target.pathname.slice(base.length));
    return path !== null && files.has(path)
      ? versionBase +
          path.split("/").map(encodeURIComponent).join("/") +
          target.search
      : null;
  };
  // A script that asks for a file by a relative address, while the page runs.
  const location = versionFile(request.url);
  if (location !== null)
    return new Response(null, {
      status: 307,
      headers: { Location: location, "Cache-Control": "no-store" },
    });
  const response = await serveAssetBuild(
    { ...build, base: "./" },
    { ...options, expectedBase: base, allowRelativeMount: true },
  );
  response.headers.set("Cache-Control", "no-store");
  // It names the page as it was built, not as it is answered here.
  response.headers.delete("ETag");
  if (
    response.status !== 200 ||
    request.method === "HEAD" ||
    !response.headers.get("Content-Type")?.startsWith("text/html")
  )
    return response;
  // The page names its files from its own folder, wherever it was opened.
  const rewriter = new HTMLRewriter();
  for (const name of ["src", "href"])
    rewriter.on(`[${name}]`, {
      element(element) {
        const address = element.getAttribute(name);
        const file =
          address !== null && URL.canParse(address, request.url)
            ? versionFile(address)
            : null;
        if (file !== null) element.setAttribute(name, file);
      },
    });
  return rewriter.transform(response);
}

/** The name an address writes in URL form; null when it isn't valid. */
function fileName(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch (cause) {
    if (cause instanceof URIError) return null;
    throw cause;
  }
}

async function serveAssetBuild(
  build: AssetBuild,
  options: {
    bucket: AssetR2Bucket;
    request: Request;
    expectedBase?: string;
    allowRelativeMount?: boolean;
    cachePublicChunks?: boolean;
    site?: boolean;
  },
): Promise<Response> {
  const base =
    build.base === "./" && options.allowRelativeMount
      ? (options.expectedBase ?? "/")
      : build.base;
  if (options.expectedBase !== undefined && base !== options.expectedBase)
    throw new AssetBuildUnavailableError();
  const url = new URL(options.request.url);
  if (url.pathname === base.slice(0, -1)) {
    url.pathname = base;
    return new Response(null, {
      status: 307,
      headers: {
        Location: url.pathname + url.search,
        "Cache-Control": "no-store",
      },
    });
  }
  if (!url.pathname.startsWith(base))
    return new Response(null, { status: 404 });
  url.pathname = "/" + url.pathname.slice(base.length);
  const assetRequest = new Request(url, options.request);
  const byPath = new Map(build.assets.map((asset) => [asset.path, asset]));
  const manifest: AssetManifest = new Map(
    build.assets.map((asset) => [
      asset.path,
      { contentType: asset.contentType, etag: asset.digest },
    ]),
  );
  // A Site of one page is a single-page app, whose router owns every address.
  // Any other Site has real pages, so a wrong address is its 404.html or none.
  const pages = build.assets.filter(({ path }) => path.endsWith(".html"));
  const onePage = pages.length === 1;
  const response = await handleAssetRequest(
    assetRequest,
    manifest,
    {
      async get(pathname) {
        const asset = byPath.get(pathname);
        if (!asset) throw new AssetBuildUnavailableError();
        const object = await options.bucket.get(asset.artifactRef);
        // This metadata and body belong to the same native get result. A changed
        // key cannot reuse old verification or leak replacement bytes.
        if (!object || !matchesAssetObject(asset, object)) {
          if (object) await object.body.cancel();
          throw new AssetBuildUnavailableError();
        }
        return object.body;
      },
    },
    {
      not_found_handling:
        options.site === true && !onePage
          ? "404-page"
          : "single-page-application",
    },
  );
  if (options.cachePublicChunks && response)
    setPublicAssetCacheControl(response, byPath.get(url.pathname)?.path);
  if (options.site === true && response && isSiteFile(response, url, byPath))
    response.headers.set("Cache-Control", siteFileCacheControl);
  if (response && response.status >= 300 && response.status < 400) {
    const location = response.headers.get("Location");
    if (location) {
      const destination = new URL(location, url);
      // Only maintained same-origin asset redirects are configured here.
      if (destination.origin !== url.origin)
        throw new AssetBuildUnavailableError();
      destination.pathname = base + destination.pathname.slice(1);
      const headers = new Headers(response.headers);
      headers.set(
        "Location",
        destination.pathname + destination.search + destination.hash,
      );
      return new Response(response.body, { status: response.status, headers });
    }
  }
  return response ?? new Response("Not Found", { status: 404 });
}

/**
 * What a found file of a Site answers with, never a page, a redirect or a miss.
 * Sixty seconds is as long as a Site that was closed can still be seen, so a
 * cache may not serve it a moment longer, not even when the Hub is away.
 */
export const siteFileCacheControl = "public, max-age=60, must-revalidate";

function isSiteFile(
  response: Response,
  url: URL,
  byPath: ReadonlyMap<string, BuildAsset>,
): boolean {
  if (response.status !== 200 && response.status !== 304) return false;
  const contentType = response.headers.get("Content-Type")?.toLowerCase();
  // A one-page Site answers a name it does not have with its page.
  if (
    contentType === undefined ||
    /^(?:text\/html|application\/xhtml)/u.test(contentType)
  )
    return false;
  return (
    byPath.has(url.pathname) || byPath.has(decodeURIComponent(url.pathname))
  );
}

/** Only the public reader supplies an exact verified manifest path here. */
function setPublicAssetCacheControl(
  response: Response,
  assetPath: string | undefined,
): void {
  if (response.status !== 200 && response.status !== 304) return;
  const contentType = response.headers.get("Content-Type")?.toLowerCase();
  // An asset-looking SPA fallback has no exact manifest path and must never
  // inherit the chunk policy from its request name.
  const isChunk =
    assetPath?.startsWith("/assets/") &&
    [
      "text/javascript",
      "text/javascript; charset=utf-8",
      "application/javascript",
      "application/javascript; charset=utf-8",
      "text/css",
      "text/css; charset=utf-8",
      "application/wasm",
    ].includes(contentType ?? "");
  if (isChunk) {
    response.headers.set(
      "Cache-Control",
      "public, max-age=31536000, immutable",
    );
  } else if (
    contentType?.startsWith("text/html") ||
    contentType?.startsWith("application/xhtml+xml") ||
    contentType?.startsWith("application/json") ||
    contentType?.startsWith("application/manifest+json")
  ) {
    // Entry HTML, navigation fallbacks and independently fetched manifests
    // must reach current eligibility even when their names look hashed.
    response.headers.set("Cache-Control", "no-store");
  }
}
