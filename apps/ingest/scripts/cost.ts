import { estimate, standard, type Workload } from "./pricing.ts";

const inputs = { ...standard };
for (const option of process.argv.slice(2)) {
  const [key, value] = option.split("=");
  if (!Object.hasOwn(inputs, key) || !value)
    throw new Error(
      "Expected name=value for " + Object.keys(inputs).join(", "),
    );
  inputs[key as keyof Workload] = Number(value);
}
console.log(
  JSON.stringify(
    { inputs, ...estimate(inputs) },
    (_k, v) => (typeof v === "number" ? Number(v.toFixed(2)) : v),
    2,
  ),
);
