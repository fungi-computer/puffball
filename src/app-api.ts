import * as Schema from "effect/Schema";
import { appCapabilityIds, type AppApi } from "./app-vocabulary.js";

import { isAppApiMethodName } from "./app-method-runtime.js";
export { appApiReservedMethodNames } from "./app-method-runtime.js";
/** Public method names, including grouped operations such as desktop.arrange. A name cannot also be a group (`files` with `files.read`). */
export const appApiMethodNameSchema = Schema.String.check(
  Schema.makeFilter(isAppApiMethodName),
);

/** Distinguish containers only after the owning JSON decoder has succeeded. */
function isJsonContainer(
  value: Schema.Json,
): value is Schema.JsonArray | Schema.JsonObject {
  return value !== null && typeof value === "object";
}

function withinDepth(value: Schema.Json, depth = 0): boolean {
  if (depth > 16) return false;
  if (isJsonContainer(value))
    for (const child of Object.values(value))
      if (!withinDepth(child, depth + 1)) return false;
  return true;
}

/** JSON Schema projections are data, bounded before a renderer or compiler reads them. */
const projection = Schema.JsonObject.pipe(
  Schema.check(
    Schema.makeFilter(
      (value) =>
        new TextEncoder().encode(JSON.stringify(value)).byteLength <= 20_000 &&
        withinDepth(value),
      { message: "App API schema exceeds its byte or depth bound" },
    ),
  ),
);

const eventName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
);

const method = Schema.Struct({
  description: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(1000)),
  ),
  input: projection,
  output: projection,
  pending: Schema.optional(Schema.Literal(true)),
  hidden: Schema.optional(Schema.Literal(true)),
  label: Schema.optional(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(48),
      Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}.!?]+$/u),
    ),
  ),
  precheck: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  ),
  firstRead: Schema.optional(Schema.Literal(true)),
  present: Schema.optional(
    Schema.Struct({
      verb: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)),
    }),
  ),
  effect: Schema.Literals(["read", "write", "external"]),
  /** The author's promise that this write may run beside the App's other calls. */
  runsBeside: Schema.optional(Schema.Literal(true)),
  requires: Schema.Array(Schema.Literals(appCapabilityIds)).pipe(
    Schema.check(
      Schema.makeFilter((values) => new Set(values).size === values.length),
    ),
  ),
}).pipe(
  Schema.check(
    Schema.makeFilter(
      ({ effect, runsBeside }) =>
        runsBeside === undefined || effect === "write",
      { message: "Only an App write declares that it runs beside others" },
    ),
  ),
);

/** The build-generated, digest-covered method and event catalog; it grants no authority. */
export const appApiSchema: Schema.Codec<AppApi> = Schema.Struct({
  methods: Schema.Record(Schema.String, method).pipe(
    Schema.check(
      Schema.makeFilter(
        (methods) =>
          Object.keys(methods).every(Schema.is(appApiMethodNameSchema)),
        { message: "Invalid App API method name" },
      ),
    ),
    Schema.check(
      Schema.makeFilter((methods) => Object.keys(methods).length <= 64),
    ),
    Schema.check(
      Schema.makeFilter(
        (methods) => {
          const names = Object.keys(methods);
          return names.every(
            (name) => !names.some((other) => other.startsWith(`${name}.`)),
          );
        },
        { message: "App API method name is also a method group" },
      ),
    ),
  ),
  toolFamily: Schema.optionalKey(
    Schema.Struct({
      name: appApiMethodNameSchema.check(
        Schema.makeFilter((name) => !name.includes(".")),
      ),
      list: appApiMethodNameSchema,
      call: appApiMethodNameSchema,
    }),
  ),
  events: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        description: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(1000),
        ),
        payload: projection,
      }),
    ).check(
      Schema.makeFilter(
        (events) => Object.keys(events).every(Schema.is(eventName)),
        { message: "Invalid App API event name" },
      ),
      Schema.makeFilter((events) => Object.keys(events).length <= 64),
    ),
  ),
}).pipe(
  Schema.check(
    Schema.makeFilter(
      (api) => {
        const first = Object.values(api.methods).filter(
          (method) => method.firstRead === true,
        );
        // A first read is started for the shell with no input and no approval,
        // so it is one visible read that takes nothing.
        const takesNothing = (input: Schema.JsonObject) =>
          Object.keys(
            Schema.is(Schema.JsonObject)(input.properties)
              ? input.properties
              : {},
          ).length === 0 &&
          !(Array.isArray(input.required) && input.required.length > 0);
        return (
          first.length <= 1 &&
          first.every(
            (method) =>
              method.effect === "read" &&
              method.hidden !== true &&
              method.precheck === undefined &&
              takesNothing(method.input),
          )
        );
      },
      {
        message:
          "An App declares at most one first read: a visible read with no input",
      },
    ),
  ),
  Schema.check(
    Schema.makeFilter(
      (api) => {
        if (api.toolFamily === undefined) return true;
        const { name, list, call } = api.toolFamily;
        const listing = api.methods[list];
        const operation = api.methods[call];
        return (
          listing?.effect === "read" &&
          operation !== undefined &&
          operation.effect !== "external" &&
          operation.hidden !== true &&
          !Object.keys(api.methods).some(
            (method) => method.split(".")[0] === name,
          )
        );
      },
      {
        message:
          "Tool family must reference declared callable methods in a distinct namespace",
      },
    ),
  ),
  Schema.check(
    Schema.makeFilter(
      (api) =>
        new TextEncoder().encode(JSON.stringify(api)).byteLength <= 256_000,
      { message: "App API exceeds its total byte bound" },
    ),
  ),
);
