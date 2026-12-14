// Only development uses local deployment state. Both entrypoints run the same resources.
import { stack } from "./alchemy.run.ts"

export default stack(true)
