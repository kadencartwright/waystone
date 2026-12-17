// The production object, plus a note of what had to be started to answer.
import { DurableObject } from "cloudflare:workers"
import { Profile as Real } from "@waystone/protocol/profile"

let isolateUsed = false
const started = () => {
  const fresh = !isolateUsed
  isolateUsed = true
  return fresh
}
export class Profile extends Real {
  #used = false
  look() {
    const object = !this.#used
    this.#used = true
    return { isolate: started(), object, traits: Object.keys(this.read()).length }
  }
  async where() {
    return colo()
  }
}
// The same without touching storage.
export class Bare extends DurableObject {
  #used = false
  look() {
    const object = !this.#used
    this.#used = true
    return { isolate: started(), object, traits: 0 }
  }
  async where() {
    return colo()
  }
}
async function colo() {
  const text = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text()
  return /colo=(\w+)/.exec(text)?.[1] ?? "?"
}
