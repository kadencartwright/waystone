import { screen } from "./screen"
import { Plus, X } from "./icons"
import type { DashboardFilters, DashboardVariable, Values } from "../core/studio"
import { Identifier } from "./studio-ui"

type FilterProps = {
  value: DashboardFilters
  change: (next: DashboardFilters) => void
  admin: boolean
  cohorts?: string[]
}

export function FilterFields({ value, change, admin, cohorts = [] }: FilterProps) {
  const set = (updates: Partial<DashboardFilters>) => change({ ...value, ...updates })
  const filters = value.filters ?? []
  return (
    <>
      <div className="studio-fields">
        <label>
          Days
          <input
            type="number"
            min={1}
            max={90}
            placeholder="Use report range"
            value={value.days ?? ""}
            onChange={(e) => set({ days: e.target.valueAsNumber || undefined })}
          />
        </label>
        <label>
          Through (UTC)
          <input
            type="date"
            min="1970-01-01"
            max="9999-12-31"
            value={value.asOf === undefined ? "" : new Date(value.asOf).toISOString().slice(0, 10)}
            onChange={(e) =>
              set({ asOf: e.target.value ? e.target.valueAsNumber + 86400000 - 1 : undefined })
            }
          />
        </label>
        <label>
          Interval
          <select
            value={value.interval ?? ""}
            onChange={(e) => set({ interval: (e.target.value as DashboardFilters["interval"]) || undefined })}
          >
            <option value="">Use report interval</option>
            <option value="day">Daily</option>
            <option value="week">Weekly</option>
          </select>
        </label>
        {admin && (
          <>
            <label>
              Breakdown
              <input
                placeholder="Event property"
                maxLength={64}
                value={value.breakdown ?? ""}
                onChange={(e) => set({ breakdown: e.target.value || undefined })}
              />
            </label>
            {!!(cohorts.length || value.cohort) && (
              <label>
                Cohort
                <select
                  value={value.cohort ?? ""}
                  onChange={(e) => set({ cohort: e.target.value || undefined })}
                >
                  <option value="">Use report cohort</option>
                  {cohorts.map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
      </div>
      {admin && (
        <>
          {filters.map((filter, i) => (
            <div className="inline bottom" key={i}>
              <label className="grow">
                Property
                <input
                  required
                  value={filter.property}
                  maxLength={64}
                  onChange={(e) =>
                    set({
                      filters: filters.map((item, j) =>
                        i === j ? { ...item, property: e.target.value } : item,
                      ),
                    })
                  }
                />
              </label>
              <label className="grow">
                Equals
                <input
                  required
                  value={filter.value}
                  maxLength={160}
                  onChange={(e) =>
                    set({
                      filters: filters.map((item, j) =>
                        i === j ? { ...item, value: e.target.value } : item,
                      ),
                    })
                  }
                />
              </label>
              <button
                type="button"
                className="icon"
                aria-label="Remove property filter"
                onClick={() => set({ filters: filters.filter((_, j) => i !== j) })}
              >
                <X />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="start"
            disabled={filters.length >= 5}
            onClick={() => set({ filters: [...filters, { property: "", value: "" }] })}
          >
            <Plus />
            Property filter
          </button>
        </>
      )}
    </>
  )
}

type Scalar = Values[string]
function ScalarField({
  type,
  value,
  change,
}: {
  type: DashboardVariable["type"]
  value: Scalar | null
  change: (item: Scalar) => void
}) {
  return type === "boolean" ? (
    <select value={String(value)} onChange={(e) => change(e.target.value === "true")}>
      <option>false</option>
      <option>true</option>
    </select>
  ) : (
    <input
      required
      type={type}
      step={type === "number" ? "any" : undefined}
      value={value === null || Number.isNaN(value) ? "" : String(value)}
      onChange={(e) => change(type === "number" ? e.target.valueAsNumber : e.target.value)}
    />
  )
}

function OptionMappings({ values, change }: { values?: Values; change: (item?: Values) => void }) {
  // Don't place invalid JSON in a draft. Native form validation keeps Save disabled until corrected.
  return (
    <label className="grow">
      Parameter overrides (JSON)
      <input
        className="mono"
        defaultValue={values && JSON.stringify(values)}
        placeholder={'{"pathname":"/listen"}'}
        onChange={(e) => {
          const input = e.target
          input.setCustomValidity("")
          if (!input.value.trim()) return change()
          try {
            const parsed = JSON.parse(input.value)
            if (
              !parsed ||
              Array.isArray(parsed) ||
              typeof parsed !== "object" ||
              Object.values(parsed).some((v) => !["boolean", "string", "number"].includes(typeof v))
            )
              throw new Error()
            change(parsed)
          } catch {
            input.setCustomValidity("Use a JSON object with text, number or boolean values.")
          }
        }}
      />
    </label>
  )
}

export function VariableFields({
  variables,
  change,
}: {
  variables: DashboardVariable[]
  change: (next: DashboardVariable[], rename?: { from: string; to?: string }) => void
}) {
  return (
    <>
      <p>
        Bind controls to query parameters on each report. Give viewers a list of choices, or leave it empty
        for admin input only.
      </p>
      {variables.map((item, i) => {
        const options = item.options ?? []
        function update(next: Partial<DashboardVariable>) {
          change(
            variables.map((v, j) => (j === i ? { ...v, ...next } : v)),
            next.key !== undefined ? { from: item.key, to: next.key } : undefined,
          )
        }
        return (
          <div className="studio-edit-tile stack" key={i}>
            <div className="between">
              <strong>Control {i + 1}</strong>
              <button
                type="button"
                className="icon"
                aria-label="Remove control"
                onClick={() =>
                  change(
                    variables.filter((_, j) => i !== j),
                    { from: item.key },
                  )
                }
              >
                <X />
              </button>
            </div>
            <div className="studio-fields">
              <label>
                Control label
                <input
                  required
                  maxLength={80}
                  value={item.label}
                  onChange={(e) => update({ label: e.target.value })}
                />
              </label>
              <Identifier label="Control key" value={item.key} change={(key) => update({ key })} />
              <label>
                Type
                <select
                  value={item.type}
                  onChange={(e) => {
                    const type = e.target.value as DashboardVariable["type"]
                    update({
                      type,
                      default: type === "text" ? "" : type === "number" ? 0 : false,
                      options: undefined,
                    })
                  }}
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="boolean">Boolean</option>
                </select>
              </label>
              <label>
                Default
                {options.length ? (
                  <select
                    required
                    value={options.findIndex((o) => o.value === item.default)}
                    onChange={(e) => update({ default: options[Number(e.target.value)].value })}
                  >
                    {options.map((option, j) => (
                      <option key={j} value={j}>
                        {option.label || String(option.value)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <ScalarField type={item.type} value={item.default} change={(v) => update({ default: v })} />
                )}
              </label>
            </div>
            {options.map((option, j) => {
              function edit(next: Partial<typeof option>) {
                update({
                  options: options.map((v, k) => (k === j ? { ...v, ...next } : v)),
                  ...(next.value !== undefined && option.value === item.default
                    ? { default: next.value }
                    : {}),
                })
              }
              return (
                <div className="dashboard-option studio-fields" key={j}>
                  <label>
                    Choice label
                    <input required value={option.label} onChange={(e) => edit({ label: e.target.value })} />
                  </label>
                  <label>
                    Choice value
                    <ScalarField type={item.type} value={option.value} change={(value) => edit({ value })} />
                  </label>
                  <OptionMappings
                    key={JSON.stringify(options.map((v) => v.label)) + j}
                    values={option.values}
                    change={(values) => edit({ values })}
                  />
                  <button
                    className="icon"
                    type="button"
                    aria-label="Remove choice"
                    onClick={() => {
                      const remaining = options.filter((_, k) => j !== k)
                      update({
                        options: remaining.length ? remaining : undefined,
                        default:
                          item.default === option.value && remaining.length
                            ? remaining[0].value
                            : item.default,
                      })
                    }}
                  >
                    <X />
                  </button>
                </div>
              )
            })}
            <button
              type="button"
              className="start"
              onClick={() => {
                const value =
                  options.length === 0
                    ? (item.default ?? "")
                    : item.type === "number"
                      ? options.length
                      : item.type === "boolean"
                        ? !options[0].value
                        : ""
                update({ options: [...options, { label: String(value), value }] })
              }}
              disabled={options.length >= 100 || (item.type === "boolean" && options.length >= 2)}
            >
              Add choice
            </button>
          </div>
        )
      })}
      <button
        className="start"
        type="button"
        disabled={variables.length >= 16}
        onClick={() => change([...variables, { label: "", key: "", type: "text", default: "" }])}
      >
        <Plus />
        Add control
      </button>
    </>
  )
}

export type DashboardInput = { variables?: Values; filters?: DashboardFilters }

export const ViewControls = screen(
  "ViewControls",
  (_: {
    variables?: DashboardVariable[]
    admin: boolean
    cohorts?: string[]
    apply: (next: DashboardInput) => void
  }) => ({ filters: {} as DashboardFilters, values: {} as Values }),
  (ui, { variables = [], admin, cohorts, apply }) => {
    const [filters, setFilters] = ui.bind("filters")
    const [values, setValues] = ui.bind("values")
    const visible = variables.filter((item) => admin || item.options?.length)
    return (
      <form
        className="stack dashboard-filters"
        onSubmit={(e) => {
          e.preventDefault()
          apply({ variables: values, filters })
        }}
      >
        {visible.length > 0 && (
          <div className="studio-fields">
            {visible.map((item) => {
              const selected = values[item.key] ?? item.default
              const update = (value: Scalar) => setValues({ ...values, [item.key]: value })
              return (
                <label key={item.key}>
                  {item.label}
                  {item.options?.length ? (
                    <select
                      value={item.options.findIndex((o) => o.value === selected)}
                      onChange={(e) => update(item.options![Number(e.target.value)].value)}
                    >
                      {item.options.map((option, index) => (
                        <option key={index} value={index}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <ScalarField type={item.type} value={selected} change={update} />
                  )}
                </label>
              )
            })}
          </div>
        )}
        <FilterFields value={filters} change={setFilters} admin={admin} cohorts={cohorts} />
        <div className="inline studio-wrap">
          <button className="primary">Apply filters</button>
          <button
            type="button"
            onClick={() => {
              setFilters({})
              setValues({})
              apply({})
            }}
          >
            Reset to saved
          </button>
        </div>
      </form>
    )
  },
)
