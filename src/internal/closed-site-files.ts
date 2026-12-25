import { fileRemovalIdCodec } from "./app-release-schema.js";
import * as Schema from "effect/Schema";
import type { AssetBuildPolicy } from "../assets.js";
import type {
  AppReleaseD1Database,
  AppReleaseR2Bucket,
} from "../cloudflare.js";
import { createCatalogReferences, oneTeamKey } from "./catalog-references.js";

/** How long a deleted Site's files stay, in case it was deleted by mistake. */
const keptMs = 7 * 24 * 60 * 60 * 1_000;
/**
 * How long a publication keeps its Team's files from being removed. It ends far
 * sooner. From then on its version protects its files itself: once verified, the
 * catalog holds the description that names them.
 */
const holdMs = 15 * 60 * 1_000;
/** Files removed in one call, the most R2 takes. */
const batchSize = 1_000;
/**
 * An attempt starts no further batch after this. The Team can't publish during
 * an attempt, and can between two of them.
 */
const attemptMs = 45 * 1_000;
/**
 * One attempt has a Site to itself this long. A scheduler that gives up on an
 * attempt doesn't stop it, so another one may only take over after the lease,
 * when the last batch has long landed.
 */
const leaseMs = 5 * 60 * 1_000;
/** A Site that failed waits this long, so it does not hold up the others. */
const retryMs = 10 * 60 * 1_000;

export const closedSiteFilesSchemaSql = `CREATE TABLE app_release_closed_site_files (public_surface_id TEXT PRIMARY KEY, app_id TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('waiting','removing','removed')), lease_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0, removed_to TEXT, CHECK((state='removing')=(lease_token IS NOT NULL))) STRICT;
CREATE INDEX app_release_closed_site_files_due ON app_release_closed_site_files(state, due_at);
CREATE INDEX app_release_closed_site_files_team ON app_release_closed_site_files(team_id, state);
CREATE TABLE app_release_team_file_holds (team_id TEXT PRIMARY KEY, until_at INTEGER NOT NULL) STRICT;`;

const siteRow = Schema.Struct({
  public_surface_id: Schema.String,
  app_id: Schema.String,
  team_id: Schema.String,
  state: Schema.Literals(["waiting", "removing"]),
  /** How far its files are removed; null while all of them are there. */
  removed_to: Schema.NullOr(Schema.String),
});
type ClosedSite = Schema.Schema.Type<typeof siteRow>;

/** Put the files of these Sites on the list once they are deleted; runs in the same transaction. */
export const closeSiteFiles = (
  database: AppReleaseD1Database,
  sites: Readonly<{ sql: string; values: readonly string[] }>,
  now: number,
) =>
  database
    .prepare(
      `INSERT INTO app_release_closed_site_files(public_surface_id,app_id,team_id,due_at,state)
       SELECT public_surface_id,app_id,publisher_team_id,?,'waiting' FROM app_release_public_surfaces
       WHERE public_surface_id IN (${sites.sql}) AND site_name IS NOT NULL AND site_deleted=1
       ON CONFLICT DO NOTHING`,
    )
    .bind(now + keptMs, ...sites.values);

/**
 * Keep every file of a Team while one of its versions is being published. Two
 * versions with the same file share one stored copy, so a publication may count
 * on a copy that a deleted Site left. False while such a copy is being removed:
 * publish again in a few minutes.
 */
export async function holdTeamFiles(
  database: AppReleaseD1Database,
  teamId: string,
  now: number,
): Promise<boolean> {
  const results = await database.batch([
    database
      .prepare(
        `INSERT INTO app_release_team_file_holds(team_id,until_at)
         SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM app_release_closed_site_files WHERE team_id=? AND state='removing')
         ON CONFLICT(team_id) DO UPDATE SET until_at=max(until_at,excluded.until_at)`,
      )
      .bind(teamId, now + holdMs, teamId),
    database
      .prepare(
        "SELECT count(*) AS removing FROM app_release_closed_site_files WHERE team_id=? AND state='removing'",
      )
      .bind(teamId),
  ]);
  const [row] = Schema.decodeUnknownSync(
    Schema.Tuple([Schema.Struct({ removing: Schema.Number })]),
  )(results[1]?.results ?? []);
  return row.removing === 0;
}

const held = `EXISTS(SELECT 1 FROM app_release_team_file_holds hold WHERE hold.team_id=site.team_id AND hold.until_at>?)`;
/** Two removals for one Team would each leave a shared file to the other. */
const alone = `NOT EXISTS(SELECT 1 FROM app_release_closed_site_files other WHERE other.team_id=site.team_id AND other.public_surface_id<>site.public_surface_id AND other.state='removing' AND other.lease_until>?)`;
const free = `site.state<>'removed' AND site.due_at<=? AND site.lease_until<=? AND NOT ${held} AND ${alone}`;

/**
 * Remove the files of Sites deleted seven days ago, a few Sites at a time.
 *
 * A file in use is never removed. An attempt starts only while no publication
 * holds the Team's files, and a publication starts only while no attempt runs;
 * one database orders the two. So while files go, every version of the Team is
 * in the catalog, and a file that any other version names stays. One attempt at
 * a time works on a Team, under a lease that outlives its last batch. It notes
 * how far it got after each batch, so the next one goes on from there and works
 * out anew which files are in use.
 */
export async function removeClosedSiteFiles(options: {
  database: AppReleaseD1Database;
  bucket: AppReleaseR2Bucket & {
    delete(keys: string[]): Promise<void>;
  };
  assetPolicy: AssetBuildPolicy;
  now: () => number;
  limit: number;
  /** Delete a page's repository at its provider; one already gone is fine. */
  removeRepository: (repository: string) => Promise<void>;
}): Promise<{ sites: number; files: number }> {
  const { database, bucket, now } = options;
  const references = createCatalogReferences(
    database,
    bucket,
    options.assetPolicy,
  );
  /** Take a Site for this attempt alone; null when it is not free any more. */
  const claim = async (site: ClosedSite): Promise<string | null> => {
    const token = fileRemovalIdCodec.generate();
    const at = now();
    const claimed = await database
      .prepare(
        `UPDATE app_release_closed_site_files AS site SET state='removing',lease_token=?,lease_until=?
         WHERE site.public_surface_id=? AND ${free} RETURNING lease_token`,
      )
      .bind(token, at + leaseMs, site.public_surface_id, at, at, at, at)
      .first();
    return claimed === null ? null : token;
  };
  /** Change a Site this attempt has; an attempt that lost it stops here. */
  const update = async (
    site: ClosedSite,
    token: string,
    set: string,
    ...values: readonly (string | number)[]
  ): Promise<void> => {
    const updated = await database
      .prepare(
        `UPDATE app_release_closed_site_files SET ${set}
         WHERE public_surface_id=? AND state='removing' AND lease_token=?
         RETURNING public_surface_id`,
      )
      .bind(...values, site.public_surface_id, token)
      .first();
    if (updated === null)
      throw new Error("Another attempt took over a deleted Site's files");
  };
  const release = (site: ClosedSite, token: string, dueAt: number) =>
    update(
      site,
      token,
      "state='waiting',lease_token=NULL,lease_until=0,due_at=?",
      dueAt,
    );
  /** The files of a Site that nothing else uses, in the order they go. */
  const unusedFiles = async (site: ClosedSite) => {
    const named = await references.appReferences(site.app_id);
    const used = await references.teamReferences(site.team_id, [], {
      described: true,
    });
    return (
      [...named.references.keys()]
        .filter((key) => oneTeamKey.test(key) && !used.has(key))
        // The lists of files go last: the next attempt needs them.
        .map((key) => {
          const isList = named.manifests.has(key);
          return { key, isList, place: `${isList ? "2" : "1"}:${key}` };
        })
        .filter(({ place }) => place > (site.removed_to ?? ""))
        .sort((one, other) => (one.place < other.place ? -1 : 1))
    );
  };
  const removeSite = async (
    site: ClosedSite,
  ): Promise<{ files: number; done: boolean } | null> => {
    const token = await claim(site);
    if (token === null) return null;
    const until = now() + attemptMs;
    try {
      const unused = await unusedFiles(site);
      if (now() >= until)
        throw new Error("Reading which files a deleted Site has took too long");
      let files = 0;
      const repository = await database
        .prepare(
          "SELECT repository_name FROM publisher_artifacts_repositories WHERE repository_name=? UNION SELECT repository_name FROM publisher_artifacts_repositories_pending WHERE repository_name=?",
        )
        .bind(site.app_id, site.app_id)
        .first();
      // From here on its versions no longer have all their files.
      await update(site, token, "removed_to=coalesce(removed_to,'')");
      while (files < unused.length) {
        if (now() >= until) {
          await release(site, token, now());
          return { files, done: false };
        }
        // A batch can fail halfway, so it never holds both files and the lists
        // that name them.
        const batch = unused
          .slice(files, files + batchSize)
          .filter(({ isList }, _, [first]) => isList === first?.isList);
        await bucket.delete(batch.map(({ key }) => key));
        await update(site, token, "removed_to=?", batch.at(-1)?.place ?? "");
        files += batch.length;
      }
      if (repository !== null) {
        await options.removeRepository(site.app_id);
        await database.batch(
          [
            "publisher_artifacts_repositories_pending",
            "publisher_artifacts_repositories",
          ].map((table) =>
            database
              .prepare(`DELETE FROM ${table} WHERE repository_name=?`)
              .bind(site.app_id),
          ),
        );
      }
      await update(
        site,
        token,
        "state='removed',lease_token=NULL,lease_until=0",
      );
      return { files, done: true };
    } catch (cause) {
      await release(site, token, now() + retryMs);
      throw cause;
    }
  };
  const at = now();
  const due = await database
    .prepare(
      `SELECT public_surface_id,app_id,team_id,state,removed_to FROM app_release_closed_site_files AS site
       WHERE ${free} ORDER BY site.removed_to IS NULL,site.due_at LIMIT ?`,
    )
    .bind(at, at, at, at, options.limit)
    .all();
  if (!due.success) throw new Error("Closed Site files unavailable");
  let sites = 0;
  let files = 0;
  const failures: unknown[] = [];
  // One Site that fails does not hold up the others.
  const attempt = async (site: typeof siteRow.Type) => {
    try {
      return { removed: await removeSite(site) };
    } catch (cause) {
      return { cause };
    }
  };
  for (const site of Schema.decodeUnknownSync(Schema.Array(siteRow))(
    due.results,
  )) {
    const outcome = await attempt(site);
    if ("cause" in outcome) failures.push(outcome.cause);
    else if (outcome.removed !== null) {
      if (outcome.removed.done) sites += 1;
      files += outcome.removed.files;
    }
  }
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      `The files of ${String(failures.length)} deleted Sites could not be removed`,
    );
  return { sites, files };
}
