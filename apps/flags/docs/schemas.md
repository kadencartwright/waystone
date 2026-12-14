# Variable schemas

In **Variables**, edit a flag and choose **Add schema** under a variable. Load an example or enter a JSON Schema object or boolean. Apply it, then save the draft. The editor validates the schema first. Saving checks every cell, including fallback and zero-weight variants. The Worker validates independently at publication. Private snapshot clients run the same validation before accepting a release. Schema validation does not run on each evaluation.

The following declarations demonstrate an enum, a regular expression, a numeric range and a nested JSON object. They belong in the flag's `variables` array.

```json
[
  { "key": "plan", "type": "string", "schema": { "enum": ["starter", "pro"] } },
  { "key": "accent", "type": "string", "schema": { "pattern": "^#[0-9a-fA-F]{6}$" } },
  { "key": "days", "type": "number", "schema": { "type": "integer", "minimum": 0, "maximum": 90 } },
  {
    "key": "card",
    "type": "json",
    "schema": {
      "type": "object",
      "required": ["title", "tags"],
      "properties": {
        "title": { "type": "string", "minLength": 1 },
        "tags": { "type": "array", "items": { "type": "string" }, "maxItems": 5 }
      },
      "additionalProperties": false
    }
  }
]
```

## Draft 2020-12

The console, Worker and TypeScript server SDK use the same Draft 2020-12 validator. Each variable carries a self-contained schema. Its base type still applies, so the top level of a `json` variable must be an object. A `true` schema adds no constraint. A `false` schema rejects every value. The configuration must satisfy every schema before publication.

For example, a card can use a trial length or a paid price. This schema rejects additional fields, requires the right field for the selected plan and reuses a price constraint.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$defs": { "amount": { "type": "number", "minimum": 0, "multipleOf": 0.01 } },
  "type": "object",
  "required": ["plan"],
  "properties": { "plan": { "enum": ["trial", "paid"] } },
  "if": { "properties": { "plan": { "const": "paid" } } },
  "then": {
    "properties": { "price": { "$ref": "#/$defs/amount" } },
    "required": ["price"]
  },
  "else": {
    "properties": { "days": { "type": "integer", "minimum": 1 } },
    "required": ["days"]
  },
  "unevaluatedProperties": false
}
```

The validator checks the contract itself against bundled meta-schemas before validating payloads. Supported assertions include conditionals, composition, dependencies, property names and patterns, tuple prefixes, bounded `contains`, uniqueness, numeric multiples and unevaluated items and properties. Standard Draft 2020-12 string formats are assertions. Metadata such as `default` and `examples` never modifies a value. The TypeScript download includes the base types. Keep code defaults in the application.

### Publication limits

- References must resolve inside the same document. Use `$defs`, fragment pointers, anchors or dynamic anchors. Only the root can declare `$id`. References that recurse without consuming a child value are rejected. The validator performs no network calls or runtime code generation.
- Unknown keywords, formats, other drafts and duplicate enum entries fail validation. Use `dependentRequired` or `dependentSchemas` for dependencies.
- `pattern` and `patternProperties` use RE2 with a 512-character limit and unanchored matching by default. Lookaround and backreferences are unavailable. String lengths count Unicode code points.
- A schema can contain up to 256 nodes at depth 12. Each value has a validation budget of 200,000 schema visits. Release size and base JSON limits still apply.
