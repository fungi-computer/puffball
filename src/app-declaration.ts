import {
  appDeclaredGillSchema,
  appStoredGillSchema,
  type AppDeclaredGill,
  type AppStoredGillEncoded,
} from "@fungi.computer/gills";
import {
  appBackendBindingsSchema,
  appBackendBindingOperation,
} from "./app-backend-bindings.js";
import * as Schema from "effect/Schema";
import { backgroundSyncAllowed } from "./internal/background-sync.js";
import { appApiMethodNameSchema, appApiSchema } from "./app-api.js";
import * as SchemaParser from "effect/SchemaParser";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  appCapabilityIds,
  appHandlers,
  appRoles,
  appRoleOfCallTarget,
  appStorageScopes,
  isAppRoleCallTarget,
  type AppDeclaration,
  type AppDeclaredCommand,
} from "./app-vocabulary.js";

export const appRoleSchema = Schema.Literals(appRoles);
export const appCapabilityIdSchema = Schema.Literals(appCapabilityIds);
export const appHandlerSchema = Schema.Literals(appHandlers);

const unique = {
  message: "App declaration entries must be unique",
};
const isUnique = (values: readonly string[]): boolean =>
  new Set(values).size === values.length;

/** Chords the shell reserves for its leader; no App may declare them. */
const reservedBindings = new Set([
  "super+k",
  "meta+k",
  "cmd+k",
  "mod+k",
  "ctrl+k",
  "control+k",
]);

const meaningful = Schema.String.pipe(
  Schema.check(Schema.isMaxLength(256)),
  Schema.check(
    Schema.makeFilter((value) => value.trim().length > 0, {
      message: "Declared command text must not be blank",
    }),
  ),
);
const order = { order: Schema.optional(Schema.Int) };
const ordered = Schema.Struct(order);

/**
 * One declared command: a Whistle definition's identity and projections.
 * Runtime-only facts (availability, typed actions, slash argument grammar)
 * are not part of the digest-covered declaration and are dropped on decode.
 */
export const appDeclaredCommandSchema: Schema.Codec<AppDeclaredCommand> =
  Schema.Struct({
    id: meaningful.pipe(
      Schema.check(
        Schema.makeFilter((id) => !id.includes(":"), {
          message: "Declared command IDs are namespace-local",
        }),
      ),
    ),
    title: meaningful,
    category: meaningful,
    description: Schema.optional(
      Schema.String.pipe(Schema.check(Schema.isMaxLength(1024))),
    ),
    sigil: Schema.optional(
      meaningful.pipe(Schema.check(Schema.isMaxLength(64))),
    ),
    projections: Schema.optional(
      Schema.Struct({
        bindings: Schema.optional(
          Schema.Struct({
            ...order,
            values: Schema.Array(meaningful).pipe(
              Schema.check(Schema.isMaxLength(16)),
              Schema.check(
                Schema.makeFilter(
                  (values) =>
                    !values.some((binding) =>
                      reservedBindings.has(binding.trim().toLowerCase()),
                    ),
                  { message: "Apps cannot bind the reserved leader chord" },
                ),
              ),
            ),
          }),
        ),
        agent: Schema.optional(
          Schema.Struct({ ...order, keybind: Schema.optional(Schema.String) }),
        ),
        help: Schema.optional(ordered),
        menu: Schema.optional(ordered),
        palette: Schema.optional(ordered),
        slash: Schema.optional(
          Schema.Struct({
            ...order,
            aliases: Schema.Array(meaningful).pipe(
              Schema.check(Schema.isMaxLength(16)),
            ),
          }),
        ),
      }),
    ),
  });

const commandsAreUnique = (commands: readonly AppDeclaredCommand[]): boolean =>
  isUnique(commands.map((command) => command.id)) &&
  isUnique(
    commands.flatMap((command) => command.projections?.slash?.aliases ?? []),
  );

const gillsAreUnique = (gills: readonly AppDeclaredGill[]): boolean =>
  isUnique(gills.map((gill) => gill.id));

/** Maintained grammar for one bounded key in an App's private storage. */
export const appStorageKeyNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9.-]{0,63}$/),
);
const storageKeyFields = Schema.Struct({
  key: appStorageKeyNameSchema,
  scopes: Schema.Array(Schema.Literals(appStorageScopes)).check(
    Schema.isMinLength(1),
    Schema.makeFilter(isUnique, unique),
  ),
  maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65536 })),
});

// Keep the nested storage contract strict when the declaration drops
// runtime-only command fields.
export const appStorageKeySchema = Schema.declareConstructor<
  typeof storageKeyFields.Type
>()(
  [storageKeyFields],
  ([fields]) =>
    (input, _self, options) =>
      SchemaParser.decodeUnknownEffect(fields)(input, {
        ...options,
        onExcessProperty: "error",
      }),
  {
    toCodecJson: () =>
      new SchemaAST.Link(
        storageKeyFields.ast,
        SchemaTransformation.passthrough(),
      ),
  },
);

const appCallFields = Schema.Struct({
  appId: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(128),
    Schema.makeFilter(
      (target) =>
        !isAppRoleCallTarget(target) || appRoleOfCallTarget(target) !== null,
      { message: "An App call names an App or a known role" },
    ),
  ),
  methods: Schema.Array(appApiMethodNameSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16),
    Schema.makeFilter(isUnique, unique),
  ),
});
const appCallSchema = Schema.declareConstructor<typeof appCallFields.Type>()(
  [appCallFields],
  ([fields]) =>
    (input, _self, options) =>
      SchemaParser.decodeUnknownEffect(fields)(input, {
        ...options,
        onExcessProperty: "error",
      }),
  {
    toCodecJson: () =>
      new SchemaAST.Link(appCallFields.ast, SchemaTransformation.passthrough()),
  },
);
/** The bounded, digest-covered allowlist shown when approving member App calls. */
export const appCallsSchema = Schema.Array(appCallSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(16),
  Schema.makeFilter(
    (calls) => isUnique(calls.map((call) => call.appId)),
    unique,
  ),
);

/** The declaration grammar, parameterized only by how one Gill decodes. */
const declarationSchemaFor = <G extends Schema.Top & { Type: AppDeclaredGill }>(
  gill: G,
) =>
  Schema.Struct({
    api: Schema.optionalKey(appApiSchema),
    repositoryScopedKeys: Schema.optionalKey(Schema.Literal(true)),
    displayName: Schema.optional(
      Schema.String.pipe(
        Schema.check(Schema.isMinLength(1)),
        Schema.check(Schema.isMaxLength(64)),
      ),
    ),
    capabilities: Schema.Array(appCapabilityIdSchema).pipe(
      Schema.check(Schema.makeFilter(isUnique, unique)),
    ),
    calls: Schema.optionalKey(appCallsSchema),
    guidance: Schema.optional(
      Schema.String.pipe(
        Schema.check(Schema.isMinLength(1)),
        Schema.check(Schema.isMaxLength(12_000)),
      ),
    ),
    handlers: Schema.Array(appHandlerSchema).pipe(
      Schema.check(Schema.makeFilter(isUnique, unique)),
    ),
    receives: Schema.optionalKey(
      Schema.Array(Schema.Literal("git.push")).check(
        Schema.isMaxLength(1),
        Schema.makeFilter(isUnique, unique),
      ),
    ),
    runsBeside: Schema.optionalKey(
      Schema.Array(Schema.Literal("git.push")).check(
        Schema.isMaxLength(1),
        Schema.makeFilter(isUnique, unique),
      ),
    ),
    icon: Schema.optionalKey(
      Schema.String.pipe(
        Schema.check(Schema.isMinLength(1)),
        Schema.check(Schema.isMaxLength(80)),
      ),
    ),
    roles: Schema.Array(appRoleSchema).pipe(
      Schema.check(Schema.makeFilter(isUnique, unique)),
    ),
    storage: Schema.optionalKey(
      Schema.Array(appStorageKeySchema).check(
        Schema.isMaxLength(16),
        Schema.makeFilter(
          (keys) => isUnique(keys.map((entry) => entry.key)),
          unique,
        ),
      ),
    ),
    commands: Schema.optional(
      Schema.Array(appDeclaredCommandSchema).pipe(
        Schema.check(Schema.isMaxLength(64)),
        Schema.check(
          Schema.makeFilter(commandsAreUnique, {
            message: "Declared command IDs and slash aliases must be unique",
          }),
        ),
      ),
    ),
    gills: Schema.optional(
      Schema.Array(gill).pipe(
        Schema.check(Schema.isMaxLength(16)),
        Schema.check(
          Schema.makeFilter(gillsAreUnique, {
            message: "Declared Gill IDs must be unique",
          }),
        ),
      ),
    ),
    backend: Schema.optional(
      Schema.Struct({
        bindings: appBackendBindingsSchema,
        sync: Schema.optionalKey(
          Schema.Struct({ method: appApiMethodNameSchema }),
        ),
      }),
    ),
  }).pipe(
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          declaration.roles.includes("shell") ===
          declaration.capabilities.includes("team.shell"),
        {
          message:
            "The shell role and team.shell capability must be declared together",
        },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          !declaration.roles.includes("settings") ||
          declaration.capabilities.includes("team.settings"),
        { message: "The settings role requires team.settings" },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          declaration.calls === undefined ||
          declaration.capabilities.includes("apps.call"),
        { message: "App calls require apps.call" },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          declaration.backend?.bindings.every(
            (binding) => binding.name !== "BACKGROUND",
          ) ?? true,
        {
          message: "BACKGROUND is host-minted and cannot be declared by an App",
        },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          backgroundSyncAllowed(declaration.api, declaration.backend?.sync),
        {
          message:
            "Background continuation must be a declared write covering all write requirements",
        },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          !(declaration.receives?.includes("git.push") ?? false) ||
          declaration.capabilities.includes("git.repository"),
        { message: "Git push reception requires git.repository" },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          declaration.runsBeside?.every(
            (fact) => declaration.receives?.includes(fact) === true,
          ) ?? true,
        { message: "An App runs beside its calls only what it receives" },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          declaration.backend?.bindings.every((binding) =>
            binding.operations.every(
              (name) =>
                appBackendBindingOperation(binding.name, name)?.requires.every(
                  (capability) => declaration.capabilities.includes(capability),
                ) === true,
            ),
          ) ?? true,
        { message: "Backend bindings require declared App capabilities" },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          !declaration.backend?.bindings.some(
            (binding) => binding.name === "APP_STORAGE",
          ) || (declaration.storage?.length ?? 0) > 0,
        { message: "App storage bindings require declared keys" },
      ),
    ),
    Schema.check(
      Schema.makeFilter(
        (declaration) =>
          Object.values(declaration.api?.methods ?? {}).every((method) =>
            method.requires.every((capability) =>
              declaration.capabilities.includes(capability),
            ),
          ),
        {
          message: "App API requires capabilities outside the App declaration",
        },
      ),
    ),
  );

/** Controls, line breaks and text-direction marks hide or reorder the words around them. */
const unseenCharacters =
  / *[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}][ \p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]*/gu;

/** Characters that draw nothing, such as zero-width spaces and joiners. */
const blankCharacters = /[\s\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Another party's words, safe to show inside the host's own question: one line,
 * in reading order. Undefined when nothing in them can be seen.
 */
export function plainLine(text: string): string | undefined {
  const plain = text.replace(unseenCharacters, " ").trim();
  return plain.replace(blankCharacters, "") === "" ? undefined : plain;
}

/**
 * The name an App declares, safe to show in the host's own questions
 * ("Approve X's permissions?"). Releases stored before such names were refused
 * still open, so read every stored name through this.
 */
export function appDisplayName(
  declaration: Pick<AppDeclaration, "displayName"> | null | undefined,
): string | undefined {
  const name = declaration?.displayName;
  return name === undefined ? undefined : plainLine(name);
}

/** Whether a new Release may carry this name; a stored one is never refused for it. */
export function hasPlainName(
  declaration: Pick<AppDeclaration, "displayName"> | null | undefined,
): boolean {
  const name = declaration?.displayName;
  return (
    name === undefined ||
    (name.search(unseenCharacters) === -1 && plainLine(name) !== undefined)
  );
}

/** Boundary codec for the digest-covered {@link AppDeclaration}; Gills require `view`. */
export const appDeclarationSchema: Schema.Codec<AppDeclaration> =
  declarationSchemaFor(appDeclaredGillSchema).pipe(
    Schema.check(
      Schema.makeFilter(hasPlainName, {
        message:
          "An App name needs visible characters, without control or text-direction ones",
      }),
    ),
  );

/**
 * Boundary codec for a declaration read from an immutable stored Release root or
 * its verified description. Gills published before surfaces existed omit
 * `view` and decode as rows; every other rule is {@link appDeclarationSchema}'s.
 */
export const storedAppDeclarationSchema: Schema.Codec<
  AppDeclaration,
  Omit<AppDeclaration, "gills"> &
    Readonly<{ gills?: readonly AppStoredGillEncoded[] | undefined }>
> = declarationSchemaFor(appStoredGillSchema);
