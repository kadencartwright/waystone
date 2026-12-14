# Variable schemas

In **Variables**, edit a flag and choose **Add schema** under a variable. Load an example or enter a JSON object. Apply it, then save the draft. The editor validates the schema first. Saving checks every cell, including fallback and zero-weight variants. The Worker validates independently at publication. Private snapshot clients run the same validation before accepting a release. Schema validation does not run on each evaluation.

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

## Supported JSON Schema vocabulary

The base variable type still applies. Use `object` for a JSON variable within a schema. Type-specific keywords only apply to values of that type, so declare the type of nested fields explicitly. The [JSON Schema object guide](https://json-schema.org/understanding-json-schema/reference/object) covers the relationship between property constraints, presence and additional properties.

| Scope | Keywords |
| --- | --- |
| General | `type` (single or array), `enum`, `const`, `title`, `description` |
| Composition | `allOf`, `anyOf`, `oneOf`, `not`, boolean subschemas |
| Numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` |
| Strings | `pattern`, `minLength`, `maxLength` |
| Arrays | `items`, `minItems`, `maxItems`, `uniqueItems` |
| Objects | `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties` |

This is a bounded subset. Other keywords, including `$ref`, are rejected. Patterns use RE2 syntax with a 512-character limit. Matches are unanchored unless the expression includes anchors. Lookaround and backreferences are unsupported. Lengths count Unicode code points. Each schema can contain up to 256 nodes at depth 12, with a per-value validation budget. No network or runtime code generation is required. The TypeScript download includes base types only. Code defaults remain the application's responsibility.
