import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type InputEvent = {
  source: "browser" | "server" | "domain";
  name: string;
  subject: string;
  uuid: string;
  at: number;
  properties: Record<string, unknown>;
};
type EventClass = { tag: string; new (...args: never[]): { readonly _tag: string } };
type Definition = {
  name: string;
  source: InputEvent["source"];
  parse: (input: unknown) => Record<string, unknown>;
};
function define<F extends Schema.Struct.Fields>(
  source: "browser" | "server",
  name: string,
  fields: F,
) {
  const schema = Schema.Struct(fields);
  const parse = (input: unknown) =>
    Option.getOrThrow(
      Schema.decodeUnknownOption(
        schema as unknown as Schema.Codec<Schema.Struct<F>["Type"], unknown, never, never>,
      )(input, { onExcessProperty: "error" }),
    );
  return { source, name, parse, schema };
}
export const ProductEvent = {
  browser: <F extends Schema.Struct.Fields>(name: string, fields: F) =>
    define("browser", name, fields),
  server: <F extends Schema.Struct.Fields>(name: string, fields: F) =>
    define("server", name, fields),
  from<C extends EventClass, const K extends Extract<keyof InstanceType<C>, string>>(
    event: C,
    options: {
      allow: readonly Exclude<K, "_tag">[];
      tenant: (e: InstanceType<C>) => string;
      subject: (e: InstanceType<C>) => string;
      id: (e: InstanceType<C>) => string;
    },
  ) {
    return (e: InstanceType<C>, at: number) => {
      if (!Object.prototype.isPrototypeOf.call(event.prototype, e))
        throw new Error("Wrong Domain event");
      return {
        tenant: options.tenant(e),
        source: "domain" as const,
        name: event.tag,
        subject: options.subject(e),
        uuid: options.id(e),
        at,
        properties: Object.fromEntries(options.allow.map((key) => [key, e[key]])),
      };
    };
  },
};
export const Capture = {
  route: (event: InputEvent) => (event.source === "browser" ? "direct" : "transactional"),
  browser: (definitions: readonly Definition[], body: unknown, subject: string): InputEvent => {
    const data = Option.getOrThrow(
      Schema.decodeUnknownOption(
        Schema.Struct({
          name: Schema.NonEmptyString,
          uuid: Schema.NonEmptyString,
          at: Schema.Int,
          properties: Schema.Unknown,
        }),
      )(body, { onExcessProperty: "error" }),
    );
    const def = definitions.find((d) => d.source === "browser" && d.name === data.name);
    if (!def || data.uuid.length > 128) throw new Error("Unknown browser event");
    return { ...data, source: "browser", subject, properties: def.parse(data.properties) };
  },
};
