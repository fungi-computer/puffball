import type { AppDeclaredGill } from "@fungi.computer/gills";
/**
 * Roles a user may assign to an App: the shell routes "open my inbox", file
 * navigation, media, Session conversations and published pages to the App the
 * Team chose.
 * `shell` selects the approved full-access shell for the Team.
 * Extend this list here; the Hub role projection then requires the new role.
 * A role's intent and payload wire format lives in `@fungi.computer/agar/roles`.
 */
export const appRoles = [
  "shell",
  "inbox",
  "files",
  "media",
  "sessions",
  "terminal",
  "pages",
  "settings",
  "repositories",
  "store",
] as const;
/** One assignable App role. */
export type AppRole = (typeof appRoles)[number];

/**
 * Every job another App can call or open by name. Each has one plain holder, or
 * none.
 */
export const appCallRoles = [
  "repositories",
  "store",
] as const satisfies readonly AppRole[];
/** One job another App can ask for. */
export type AppCallRole = (typeof appCallRoles)[number];
/** What people call each of those jobs. */
export const appCallRoleJobs = {
  repositories: "repositories",
  store: "the store",
} as const satisfies Record<AppCallRole, string>;
/** Whether another App can ask for this job. */
export function isAppCallRole(role: string): role is AppCallRole {
  return Object.hasOwn(appCallRoleJobs, role);
}

const appRoleCallPrefix = "role:";

/**
 * The call target that means "whichever App the Team put in this role". An App
 * id never holds a colon, so the two never collide in a declaration.
 */
export function appRoleCallTarget<Role extends AppCallRole>(role: Role) {
  return `${appRoleCallPrefix}${role}` as const;
}

/** Whether a call target asks for a role rather than one App. */
export function isAppRoleCallTarget(target: string): boolean {
  return target.startsWith(appRoleCallPrefix);
}

/** The job a call target asks for; null for an App id or an unknown job. */
export function appRoleOfCallTarget(target: string): AppCallRole | null {
  return (
    appCallRoles.find((role) => appRoleCallTarget(role) === target) ?? null
  );
}

/** The directory facts role resolution needs from one listed App. */
export type RoleCandidate = Readonly<{
  surfaceId: string;
  availability: "available" | "unavailable";
  roles: readonly AppRole[];
  /** The host's own shipped App, not one a person added. */
  builtIn?: boolean;
}>;

/** One role's effective App and whether the Team chose it. */
export type EffectiveAppRole = Readonly<{
  surfaceId: string | null;
  chosen: boolean;
}>;

/**
 * Project committed role choices onto the Apps a directory lists now. This is
 * the one answer to who holds a job: Settings shows it and calls and opens
 * reach it. A choice is a routing preference, never a grant.
 *
 * A job another App can ask for ({@link appCallRoles}) is handed people's
 * data, so only two Apps can ever hold it: the chosen one while it is
 * installed, or else the built-in one. Either being unavailable leaves the job
 * unheld, and no other App takes it up by declaring the role.
 *
 * Every other role opens something for the person, so when the chosen App
 * can't fill it, the first available listed App does (see ADR
 * "no-privileged-apps-and-app-roles").
 */
export function resolveAppRoles(
  choices: ReadonlyMap<AppRole, string>,
  candidates: readonly RoleCandidate[],
) {
  const resolve = (role: AppRole): EffectiveAppRole => {
    const installed = candidates.filter(({ roles }) => roles.includes(role));
    const able = installed.filter(
      ({ availability }) => availability === "available",
    );
    const chosen = installed.find(
      ({ surfaceId }) => surfaceId === choices.get(role),
    );
    let holder: RoleCandidate | undefined;
    if (isAppCallRole(role)) {
      const kept = chosen ?? installed.find(({ builtIn }) => builtIn === true);
      holder = able.find((candidate) => candidate === kept);
    } else {
      holder = able.find((candidate) => candidate === chosen) ?? able[0];
    }
    return {
      surfaceId: holder?.surfaceId ?? null,
      chosen: holder !== undefined && holder === chosen,
    };
  };
  // A new role in the vocabulary fails here until the directory projects it.
  return {
    shell: resolve("shell"),
    inbox: resolve("inbox"),
    files: resolve("files"),
    media: resolve("media"),
    sessions: resolve("sessions"),
    terminal: resolve("terminal"),
    pages: resolve("pages"),
    settings: resolve("settings"),
    repositories: resolve("repositories"),
    store: resolve("store"),
  } satisfies Record<AppRole, EffectiveAppRole>;
}

/**
 * Host capabilities an App may request. A request is never authority; the
 * Team's installation grants decide. Extend this list here.
 */
export const appCapabilityIds = [
  "approvals",
  "team.issue-index.read",
  "agent.list",
  "agent.manage",
  "agent.rename",
  "agent.avatar",
  "agent.instructions",
  "agent.toolPolicy",
  "agent.extensions",
  "agent.stop",
  "agent.read",
  "agent.send",
  "computer.list",
  "computer.readFile",
  "computer.writeFile",
  "computer.execute",
  "computer.create",
  "computer.manage",
  "llm.generation",
  "media.generation",
  "media.share",
  "games:servers",
  "git.repository",
  "apps.open",
  "apps.fork",
  "apps.call",
  "app.storage",
  "app.events.emit",
  "team.shell",
  "team.settings",
  "marketplace.browse",
  "marketplace.purchase",
  "workflow.run",
  "workflow.publish",
  "workflow.arm",
  "world",
  "channels.read",
  "channels.personal.manage",
  "billing.read",
  "pages.read",
  "pages.manage",
] as const;
/**
 * What Full access means for a method that requires this capability: `auto`
 * lets an Agent with Full access run it unasked; `human` always asks a person,
 * because it publishes, builds, spends, or changes Agents, authority, members
 * or keys. Every capability must decide: the record type has no default, so a
 * new capability id does not compile until it is classified here.
 */
export const appCapabilityFullAccess = {
  approvals: "human",
  "team.issue-index.read": "auto",
  "agent.list": "auto",
  "agent.manage": "human",
  "agent.rename": "auto",
  "agent.avatar": "auto",
  "agent.instructions": "human",
  "agent.toolPolicy": "human",
  "agent.extensions": "human",
  "agent.stop": "auto",
  "agent.read": "auto",
  "agent.send": "auto",
  "computer.list": "auto",
  "computer.readFile": "auto",
  "computer.writeFile": "auto",
  "computer.execute": "auto",
  "computer.create": "human",
  "computer.manage": "human",
  "llm.generation": "auto",
  "media.generation": "auto",
  "media.share": "human",
  "games:servers": "human",
  "git.repository": "auto",
  "apps.open": "auto",
  "apps.fork": "human",
  "apps.call": "human",
  "app.storage": "auto",
  "app.events.emit": "auto",
  "team.shell": "human",
  "team.settings": "human",
  "marketplace.browse": "auto",
  "marketplace.purchase": "human",
  "workflow.run": "auto",
  "workflow.publish": "human",
  "workflow.arm": "human",
  world: "human",
  "channels.read": "auto",
  "channels.personal.manage": "human",
  "billing.read": "auto",
  "pages.read": "auto",
  "pages.manage": "human",
} as const satisfies Record<
  (typeof appCapabilityIds)[number],
  "auto" | "human"
>;

/** Whether a method that requires these capabilities may never be auto-approved. */
export function requiresHumanApproval(
  requires: readonly (typeof appCapabilityIds)[number][],
): boolean {
  return requires.some(
    (capability) => appCapabilityFullAccess[capability] === "human",
  );
}

/**
 * Capabilities that reach the whole Team. Only a Team owner may approve one, or
 * change the code of an App that holds one.
 */
export const ownerApprovedCapabilities = [
  "team.shell",
  "team.settings",
] as const satisfies readonly (typeof appCapabilityIds)[number][];
/** One capability only a Team owner may approve. */
export type OwnerApprovedCapability =
  (typeof ownerApprovedCapabilities)[number];
/** Whether only a Team owner may approve this capability. */
export const isOwnerApprovedCapability = (
  capability: string,
): capability is OwnerApprovedCapability =>
  ownerApprovedCapabilities.some((owned) => owned === capability);

/** One requestable host capability id. */
export type AppCapabilityId = (typeof appCapabilityIds)[number];

/** Backend requests are narrower than the App capabilities a Team approves. */
export type { AppBackendBinding } from "./app-backend-binding-vocabulary.js";
import type { AppBackendBinding } from "./app-backend-binding-vocabulary.js";

/**
 * Effect-free DTO projection of the owning JSON schema; equality is tested.
 * Workers RPC's Serializable mapping unfolds anonymous inline recursion.
 * A named array branch bounds it without expanding an inline array,
 * without importing Effect into this declaration graph.
 * @inline
 */
export type AppApiJsonValue =
  null | boolean | number | string | AppApiJsonArray | AppApiJsonObject;
/**
 * Named recursive array branch required by the Workers RPC type mapper.
 * @inline
 */
export type AppApiJsonArray = {
  readonly [index: number]: AppApiJsonValue;
  readonly length: number;
};
/**
 * Package-internal declaration name; the public root exports AppApi.
 * @inline
 */
export type AppApiJsonObject = {
  readonly [key: string]: AppApiJsonValue;
};

/** Build-generated method and event metadata. This data-only projection grants no authority. */
export type AppApi = Readonly<{
  methods: Readonly<
    Record<
      string,
      Readonly<{
        description: string;
        input: AppApiJsonObject;
        output: AppApiJsonObject;
        effect: "read" | "write" | "external";
        requires: readonly AppCapabilityId[];
        /** This method may return Agar's shared Pending result while working. */
        pending?: true | undefined;
        /** Omit from Workflow and tool discovery, without changing direct-call authority. */
        hidden?: true | undefined;
        /** What a person reads on an approval card for this write; `description` is for the Agent. */
        label?: string | undefined;
        /** A write names the hidden read method the Hub calls with its input before asking anyone to approve it. */
        precheck?: string | undefined;
        /** The one read the Hub starts when this App's shell lease is prepared. */
        firstRead?: true | undefined;
        /** The author's promise that this write may run beside the App's other calls. */
        runsBeside?: true | undefined;
        /** Finished calls read as a person-facing row projected by the App's hidden `present` method. */
        present?: Readonly<{ verb: string }> | undefined;
      }>
    >
  >;
  /** A signed dynamic tool namespace; its methods remain subject to ordinary admission. */
  toolFamily?: Readonly<{ name: string; list: string; call: string }>;
  /** Declared event payload schemas; hosts validate emits against the selected Release. */
  events?: Readonly<
    Record<
      string,
      Readonly<{
        description: string;
        payload: AppApiJsonObject;
      }>
    >
  >;
}>;

/** Navigation requests an App can handle for the shell. */
export const appHandlers = ["file.open"] as const;
/** One shell navigation request an App can handle. */
export type AppHandler = (typeof appHandlers)[number];

/**
 * One command an App declares so the backend can advertise it before the App
 * is open: the identity, labels and projections of a Whistle definition.
 * Availability, typed action schemas and slash argument grammars are runtime
 * facts the mounted App registers, so they are not part of the declaration.
 */
export type AppDeclaredCommand = Readonly<{
  id: string;
  title: string;
  category: string;
  description?: string | undefined;
  /** Optional Sigil to use in command rows. */
  sigil?: string | undefined;
  projections?:
    | Readonly<{
        bindings?:
          | (Readonly<{ order?: number | undefined }> &
              Readonly<{ values: readonly string[] }>)
          | undefined;
        agent?:
          | (Readonly<{ order?: number | undefined }> &
              Readonly<{ keybind?: string | undefined }>)
          | undefined;
        help?: Readonly<{ order?: number | undefined }> | undefined;
        menu?: Readonly<{ order?: number | undefined }> | undefined;
        palette?: Readonly<{ order?: number | undefined }> | undefined;
        slash?:
          | (Readonly<{ order?: number | undefined }> &
              Readonly<{ aliases: readonly string[] }>)
          | undefined;
      }>
    | undefined;
}>;

/** A declared layer of the App's own JSON data; never a cross-Team scope. */
export const appStorageScopes = ["team", "member"] as const;
/** The shared Team default or the calling member's private override. */
export type AppStorageScope = (typeof appStorageScopes)[number];
/** One digest-covered key and the bounds its App agrees to use. */
export type AppStorageKey = Readonly<{
  key: string;
  scopes: readonly AppStorageScope[];
  maxBytes: number;
}>;

/**
 * What an App asks of the host, covered by its Release digest. Every App,
 * first-party or not, uses this same declaration; there is no other source.
 */
export type AppDeclaration = Readonly<{
  /** Generated from the backend's typed method definitions during its build. */
  api?: AppApi;
  displayName?: string | undefined;
  capabilities: readonly AppCapabilityId[];
  /** This Release enforces host-attested repository and key-owned Change scope. */
  repositoryScopedKeys?: true;
  /** Member-only calls to named Apps; a declaration never lends target grants. */
  calls?:
    | readonly Readonly<{ appId: string; methods: readonly string[] }>[]
    | undefined;
  /**
   * Instructions the App gives every Agent the Team has granted it. The Hub
   * relays the text; it writes none of its own for any one App.
   */
  guidance?: string | undefined;
  handlers: readonly AppHandler[];
  /** Host-delivered lifecycle facts requested by this Release; never method names. */
  receives?: readonly "git.push"[] | undefined;
  /**
   * Received facts the App handles beside its other calls instead of alone.
   *
   * This is the author's promise, which no host can check: every write on that
   * path leaves the App's data valid for a reader, the result is stored in one
   * transaction that refuses when something it was built on has moved, and the
   * same fact handled twice counts once. Nothing about one call may be kept in
   * a module variable. A false promise mixes up this App's own data. A call can
   * also end without an answer after it has saved.
   */
  runsBeside?: readonly "git.push"[] | undefined;
  icon?: string;
  roles: readonly AppRole[];
  /** Bounded, digest-covered keys for this installation’s own data. */
  storage?: readonly AppStorageKey[] | undefined;
  /** The App's command catalog; omitted when it declares none. */
  commands?: readonly AppDeclaredCommand[] | undefined;
  /** Compact data views are optional and remain bound to this Release digest. */
  gills?: readonly AppDeclaredGill[] | undefined;
  backend?:
    | Readonly<{
        bindings: readonly AppBackendBinding[];
        /** Ordinary write continuation, freshly admitted as the retained member. */
        sync?: Readonly<{ method: string }>;
      }>
    | undefined;
}>;

/** The declaration of an App that asks for nothing. */
export const emptyAppDeclaration: AppDeclaration = Object.freeze({
  capabilities: [],
  handlers: [],
  roles: [],
});

/** An empty declaration is omitted from the manifest to keep digests stable. */
export const isEmptyAppDeclaration = (declaration: AppDeclaration): boolean =>
  declaration.api === undefined &&
  declaration.repositoryScopedKeys === undefined &&
  declaration.displayName === undefined &&
  declaration.capabilities.length === 0 &&
  (declaration.calls?.length ?? 0) === 0 &&
  declaration.handlers.length === 0 &&
  (declaration.receives?.length ?? 0) === 0 &&
  (declaration.runsBeside?.length ?? 0) === 0 &&
  declaration.roles.length === 0 &&
  declaration.icon === undefined &&
  declaration.guidance === undefined &&
  (declaration.commands?.length ?? 0) === 0 &&
  (declaration.gills?.length ?? 0) === 0 &&
  (declaration.storage?.length ?? 0) === 0 &&
  (declaration.backend?.bindings.length ?? 0) === 0;
