import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { assetBuildMediaType, decodeAssetBuild } from "../assets.js";
import type { AssetBuildPolicy } from "../assets.js";
import type {
  AppReleaseD1Database,
  AppReleaseR2Bucket,
} from "../cloudflare.js";
import { verifiedAppDescriptionSchema } from "./app-release-schema.js";

const releaseRow = Schema.Struct({
  release_id: Schema.String,
  app_id: Schema.String,
  artifact_ref: Schema.String,
  media_type: Schema.NullOr(Schema.String),
  description_json: Schema.NullOr(Schema.String),
  verified: Schema.Literals([0, 1]),
});
const pageSize = 1_000;
/** Manifests read from the store at the same time. */
const manifestReads = 16;

/**
 * Keys only one Team's versions can name: an uploaded file starts with a digest
 * of the Team that owns it, and a prepared version's own key is a digest that
 * covers its App id, which one Team registered. Any other key may be shared between Teams.
 */
export const oneTeamKey = /^artifact:(?:o[0-9a-f]{32}-|[0-9a-f]{64}$)/u;

/** A stored key and the Apps whose versions name it. */
type CatalogReferences = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Which versions in the catalog name a stored object: the version itself, the
 * page and backend it describes, and every file its asset manifest lists. It
 * reads a page at a time, so the number of versions never stops it.
 */
export function createCatalogReferences(
  database: AppReleaseD1Database,
  bucket: AppReleaseR2Bucket,
  assetPolicy: AssetBuildPolicy | undefined,
) {
  const files = async (
    manifest: string,
    gone: "refused" | "empty",
  ): Promise<readonly string[]> => {
    if (!assetPolicy)
      throw new Error(
        "App Release asset policy required for erasure inventory",
      );
    const object = await bucket.get(manifest);
    if (object === null && gone === "empty") return [];
    if (!object || object.size > assetPolicy.maxManifestBytes)
      throw new Error("App Release asset manifest is unavailable");
    return decodeAssetBuild(
      new Uint8Array(await object.arrayBuffer()),
      assetPolicy,
    ).assets.map(({ artifactRef }) => artifactRef);
  };
  const read = async (
    where: string,
    values: readonly string[],
    {
      gone = "refused",
      described = false,
    }: Readonly<{
      /** A list of files that is no longer stored: an error, or an empty list. */
      gone?: "refused" | "empty";
      /** Refuse a verified version that doesn't say which files it has. */
      described?: boolean;
    }> = {},
  ): Promise<{
    references: CatalogReferences;
    /** The keys that hold a list of files. */
    manifests: ReadonlySet<string>;
  }> => {
    const lists = new Set<string>();
    const references = new Map<string, Set<string>>();
    const add = (key: string, appId: string) => {
      const owners = references.get(key) ?? new Set<string>();
      owners.add(appId);
      references.set(key, owners);
    };
    let after = "";
    for (;;) {
      const result = await database
        .prepare(
          `SELECT release.release_id,release.app_id,release.artifact_ref,format.media_type,metadata.description_json,
             EXISTS(SELECT 1 FROM app_release_release_verifications v WHERE v.release_id=release.release_id) AS verified
           FROM app_release_releases AS release
           LEFT JOIN app_release_release_verification_formats AS format USING(release_id)
           LEFT JOIN app_release_release_verification_metadata AS metadata USING(release_id)
           WHERE release.release_id>? AND ${where}
           ORDER BY release.release_id LIMIT ${String(pageSize)}`,
        )
        .bind(after, ...values)
        .all();
      if (!result.success) throw new Error("App Release erasure read failed");
      const page = Schema.decodeUnknownSync(Schema.Array(releaseRow))(
        result.results,
      );
      const manifests: { key: string; appId: string }[] = [];
      for (const release of page) {
        if (
          described &&
          release.verified === 1 &&
          release.description_json === null
        )
          throw new Error("A verified version does not say which files it has");
        add(release.artifact_ref, release.app_id);
        const description =
          release.description_json === null
            ? null
            : Schema.decodeUnknownSync(
                Schema.fromJsonString(verifiedAppDescriptionSchema),
              )(release.description_json);
        const children = [
          description?.ui ?? null,
          description?.backend?.artifact ?? null,
        ].filter((child) => child !== null);
        for (const child of children) add(child.artifactRef, release.app_id);
        for (const { key, mediaType } of [
          { key: release.artifact_ref, mediaType: release.media_type },
          ...children.map((child) => ({
            key: child.artifactRef,
            mediaType: child.mediaType,
          })),
        ])
          if (mediaType === assetBuildMediaType)
            manifests.push({ key, appId: release.app_id });
        for (const { key } of manifests) lists.add(key);
      }
      await Effect.runPromise(
        Effect.forEach(
          manifests,
          ({ key, appId }) =>
            Effect.promise(async () => {
              for (const file of await files(key, gone)) add(file, appId);
            }),
          { concurrency: manifestReads, discard: true },
        ),
      );
      const last = page.at(-1);
      if (last === undefined || page.length < pageSize)
        return { references, manifests: lists };
      after = last.release_id;
    }
  };
  // Of a deleted Site whose files are gone, or going, the versions stay listed.
  const kept = `NOT EXISTS(SELECT 1 FROM app_release_closed_site_files closed WHERE closed.app_id=release.app_id AND (closed.state<>'waiting' OR closed.removed_to IS NOT NULL))`;
  const teamApps = `(SELECT app_id FROM app_release_team_publishers WHERE team_id=? UNION SELECT value FROM json_each(?))`;
  return {
    /** What one App's versions name, also when part of it is removed already. */
    appReferences: (appId: string) =>
      read("release.app_id=?", [appId], {
        gone: "empty",
        described: true,
      }),
    /**
     * What a Team's versions name. `appIds` adds Apps of it that already left
     * its register; `bought` reads only versions that another Team bought,
     * and `described` refuses a version that hides which files it has.
     */
    teamReferences: async (
      teamId: string,
      appIds: readonly string[] = [],
      {
        bought = false,
        described = false,
      }: Readonly<{ bought?: boolean; described?: boolean }> = {},
    ): Promise<CatalogReferences> => {
      const scope = `release.app_id IN ${teamApps} AND ${kept}`;
      const values = [teamId, JSON.stringify(appIds)];
      const { references } = bought
        ? await read(
            `${scope} AND EXISTS (SELECT 1 FROM app_release_buyer_references b WHERE b.release_id=release.release_id AND b.buyer_team_id<>?)`,
            [...values, teamId],
          )
        : await read(scope, values, { described });
      return references;
    },
    /** The keys among `keys` that a version outside the Team names. */
    usedElsewhere: async (
      teamId: string,
      appIds: readonly string[],
      keys: readonly string[],
    ): Promise<ReadonlySet<string>> => {
      const shared = keys.filter((key) => !oneTeamKey.test(key));
      if (shared.length === 0) return new Set();
      const { references } = await read(
        `release.app_id NOT IN ${teamApps} AND ${kept}`,
        [teamId, JSON.stringify(appIds)],
      );
      return new Set(shared.filter((key) => references.has(key)));
    },
  };
}
